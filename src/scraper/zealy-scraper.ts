import { chromium, Browser, Page, BrowserContext } from "playwright";
import { NormalizedQuest, ScanResult } from "../types";
import { buildNormalizedQuest } from "./quest-extractor";
import { isQuestAnchor, extractQuestIdFromAnchor } from "./selectors";
import { createLogger } from "../utils/logger";
import { env } from "../config/env";
import * as fs from "fs";
import * as path from "path";
import { defaultNavigationGate } from "../utils/navigation-gate";

const logger = createLogger("zealy-scraper");

// Shared browser instance (lazy singleton)
let sharedBrowser: Browser | null = null;
let browserClosing = false;

export async function getSharedBrowser(): Promise<Browser> {
  if (sharedBrowser && sharedBrowser.isConnected()) {
    return sharedBrowser;
  }

  const executablePath = getExecutablePath();
  const launchOptions: { headless: boolean; executablePath?: string; args: string[] } = {
    headless: env.SCRAPER_HEADLESS,
    args: [
      "--disable-dev-shm-usage",
      "--no-sandbox",
      "--disable-gpu",
    ],
  };
  if (executablePath) {
    launchOptions.executablePath = executablePath;
    logger.info({ executablePath }, "Using custom Playwright executable path");
  }

  logger.info("Launching shared Chromium instance...");
  const startTime = Date.now();
  sharedBrowser = await chromium.launch(launchOptions);
  const duration = Date.now() - startTime;
  logger.debug({ duration }, "Shared Chromium instance launched");

  // Handle disconnection
  sharedBrowser.on("disconnected", () => {
    if (!browserClosing) {
      logger.warn("Browser disconnected, will relaunch on next scan");
      sharedBrowser = null;
    }
  });

  return sharedBrowser;
}

export async function closeSharedBrowser(): Promise<void> {
  browserClosing = true;
  if (sharedBrowser) {
    await sharedBrowser.close();
    sharedBrowser = null;
    logger.info("Shared Chromium instance closed");
  }
}

// Resolve Playwright executable path from env (for custom install locations)
function getExecutablePath(): string | undefined {
  const customPath = process.env.PLAYWRIGHT_BROWSERS_PATH;
  if (customPath && fs.existsSync(customPath)) {
    try {
      const entries = fs.readdirSync(customPath);
      for (const entry of entries) {
        if (entry.startsWith("chromium_headless_shell-")) {
          const exePath = path.join(customPath, entry, "chrome-headless-shell-linux64", "chrome-headless-shell");
          if (fs.existsSync(exePath)) {
            return exePath;
          }
        }
      }
    } catch {
      // Ignore, fallback to default
    }
  }
  return undefined;
}

interface AnchorData {
  id: string;
  href: string;
  innerHTML: string;
  innerText: string;
  parentText?: string;
  isLocked?: boolean;
}

export interface PageDiagnostics {
  title: string;
  url: string;
  bodyTextPreview: string;
  htmlLength: number;
  elementCounts: Record<string, number>;
  anchorSample: Array<{ href: string; id: string | null; classes: string; text: string }>;
  allAnchorSample: Array<{ href: string; id: string | null; classes: string; text: string }>;
  httpStatus: number | null;
  apiCalls: string[];
  consoleErrors: string[];
}

const EXTRACT_ANCHORS_SCRIPT = `
(() => {
  // Find all anchors that might be quest links - match both /questboard/ and /cw/.../questboard/
  const anchors = document.querySelectorAll('a[href*="/questboard/"]');
  return Array.from(anchors).map(anchor => {
    // Get parent quest card text for reward extraction
    let parentText = '';
    let parent = anchor.parentElement;
    let depth = 0;
    while (parent && depth < 5) {
      if (parent.className.includes('quest-card') || parent.className.includes('z-0') || parent.tagName === 'DIV') {
        parentText = parent.textContent || '';
        break;
      }
      parent = parent.parentElement;
      depth++;
    }
    return {
      id: anchor.id,
      href: anchor.href,
      innerHTML: anchor.innerHTML,
      innerText: anchor.innerText,
      parentText: parentText,
      isLocked: false,
    };
  });
})()
`;

const EXTRACT_QUEST_CARDS_SCRIPT = `
(() => {
  // Find quest cards as divs that contain anchors with /questboard/ links
  // Using the same selectors as quick-test.ts that successfully found 27 quests
  const cards = document.querySelectorAll(
    'div[class*="quest-card"], div[class*="z-0"], div[class*="quest-card-gradient"], ' +
    'div[data-state], div[type="button"][class*="quest-card"]'
  );
  return Array.from(cards)
    .filter(card => card.querySelector('a[href*="/questboard/"]') !== null)
    .map(card => {
      const anchor = card.querySelector('a[href*="/questboard/"]');
      if (!anchor) return null;
      return {
        id: anchor.id || card.id,
        href: anchor.href,
        innerHTML: anchor.innerHTML,
        innerText: anchor.innerText || card.textContent || '',
        parentText: card.textContent || '',
        isLocked: false,
      };
    })
    .filter(Boolean);
})()
`;

const EXTRACT_LOCKED_QUESTS_SCRIPT = `
(() => {
  // Find locked quest cards - divs with aria-disabled="true" or data-disabled="true"
  // that contain quest information but no clickable anchor
  const cards = document.querySelectorAll(
    'div[aria-disabled="true"], div[data-disabled="true"]'
  );
  return Array.from(cards)
    .filter(card => {
      // Must have an ID and some text content (quest name)
      const hasId = card.id && card.id.length > 5;
      const hasQuestName = card.textContent && card.textContent.trim().length > 0;
      // Check if it's a quest card by looking for quest-related classes or structure
      const isQuestCard = card.className.includes('quest') ||
                          card.querySelector('[class*="quest"]') !== null ||
                          card.querySelector('span[class*="quest-card-quest-name"]') !== null;
      return hasId && hasQuestName && isQuestCard;
    })
    .map(card => {
      // Try to find an anchor inside for the href (might be present but disabled)
      const anchor = card.querySelector('a[href*="/questboard/"]');
      // Try to extract quest ID from the card or any nested element
      let questId = card.id;
      if (!questId || questId.length <= 5) {
        // Try to find in child elements
        const childWithId = card.querySelector('[id]');
        if (childWithId && childWithId.id.length > 5) {
          questId = childWithId.id;
        }
      }
      return {
        id: questId,
        href: anchor?.href || '',
        innerHTML: card.innerHTML,
        innerText: card.textContent || '',
        parentText: card.textContent || '',
        isLocked: true,
      };
    })
    .filter(q => q.id && q.id.length > 5);
})()
`;

export class ZealyQuestScraper {
  private context: BrowserContext | null = null;

  // Public getter for context (needed for measurement script)
  getContext(): BrowserContext | null {
    return this.context;
  }

  async initialize(): Promise<void> {
    if (this.context) return;

    const browser = await getSharedBrowser();
    this.context = await browser.newContext({
      userAgent:
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36",
      viewport: { width: 1280, height: 720 },
    });

    // Block unnecessary resources to speed up loading
    if (env.SCRAPER_BLOCK_RESOURCES !== false) {
      await this.context.route("**/*", (route) => {
        const request = route.request();
        const resourceType = request.resourceType();
        const url = request.url();

        // Block images, media, fonts, and common analytics/tracker domains
        if (
          resourceType === "image" ||
          resourceType === "media" ||
          resourceType === "font" ||
          /google-analytics\.com|googletagmanager\.com|facebook\.net|doubleclick\.net|analytics\.tiktok\.com|segment\.com|mixpanel\.com|amplitude\.com|hotjar\.com|fullstory\.com|sentry\.io|datadog\.com|newrelic\.com/.test(url)
        ) {
          route.abort();
        } else {
          route.continue();
        }
      });
      logger.debug("Resource blocking enabled (images, media, fonts, analytics)");
    }

    logger.info("Browser context initialized with resource blocking");
  }

  async close(): Promise<void> {
    if (this.context) {
      await this.context.close();
      this.context = null;
      logger.debug("Browser context closed");
    }
  }

  /**
   * Loads a page and reports everything we learn about its structure.
   * Used for debugging when scans come back empty.
   */
  async diagnose(url: string): Promise<PageDiagnostics> {
    await this.initialize();

    if (!this.context) {
      throw new Error("Browser context not initialized");
    }

    const page = await this.context.newPage();
    const apiCalls: string[] = [];
    const consoleErrors: string[] = [];

    page.on("response", (response) => {
      const requestUrl = response.url();
      if (/api|graphql|quest/i.test(requestUrl) && !/\.(js|css|png|jpg|svg|woff2?)/i.test(requestUrl)) {
        apiCalls.push(`${response.status()} ${requestUrl}`);
      }
    });

    page.on("console", (msg) => {
      if (msg.type() === "error") {
        consoleErrors.push(msg.text());
      }
    });

    try {
      const response = await page.goto(url, {
        waitUntil: "domcontentloaded",
        timeout: env.SCRAPER_TIMEOUT,
      });

      await this.waitForQuestContent(page);
      await this.scrollToLoadMore(page);

      const diagnostics = await page.evaluate(() => {
        const count = (selector: string) => {
          try {
            return document.querySelectorAll(selector).length;
          } catch {
            return -1;
          }
        };

        // Use type assertion to bypass strict type checking for DOM queries
        const rawAnchors: Array<{
          href: string;
          id: string | null;
          classes: string;
          text: string;
        }> = [];

        const allAnchors = document.querySelectorAll("a");
        for (let i = 0; i < allAnchors.length; i++) {
          const a = allAnchors[i];
          if (a && a.nodeType === 1) { // Node type 1 = ELEMENT_NODE
            rawAnchors.push({
              href: a.href,
              id: a.id,
              classes: a.className,
              text: (a.innerText || "").trim().slice(0, 80),
            });
          }
        }

        const questboardAnchors = rawAnchors.filter(
          (a) => a.href.includes("/questboard/") || a.href.includes("/quest/")
        );

        return {
          title: document.title,
          url: document.location.href,
          bodyTextPreview: (document.body?.innerText || "").slice(0, 1500),
          htmlLength: document.documentElement.outerHTML.length,
          elementCounts: {
            "a[href*=\"/questboard/\"]": count('a[href*="/questboard/"]'),
            "a[id][href*=\"/questboard/\"]": count('a[id][href*="/questboard/"]'),
            "a[href*=\"/quest/\"]": count('a[href*="/quest/"]'),
            "[class*=\"quest\"]": count('[class*="quest"]'),
            "[class*=\"card\"]": count('[class*="card"]'),
            "[class*=\"item\"]": count('[class*="item"]'),
            "[data-testid*=\"quest\"]": count('[data-testid*="quest"]'),
            "h1, h2, h3, h4": count("h1, h2, h3, h4"),
          },
          anchorSample: questboardAnchors.slice(0, 25),
          allAnchorSample: rawAnchors.slice(0, 25),
        };
      });

      return {
        ...diagnostics,
        httpStatus: response?.status() ?? null,
        apiCalls: apiCalls.slice(0, 30),
        consoleErrors: consoleErrors.slice(0, 15),
      };
    } finally {
      await page.close();
    }
  }

  async scanProject(
    url: string,
    projectSlug: string,
    projectName: string,
    previousQuestCount: number = 0,
    projectId?: string,
    deadline?: number
  ): Promise<ScanResult> {
    await this.initialize();
    const startTime = Date.now();
    const effectiveDeadline = deadline ?? (startTime + 120_000); // 120s hard deadline
    const maxRetries = env.SCRAPER_RETRIES ?? 3;

    if (!this.context) {
      throw new Error("Browser context not initialized");
    }

    let lastError: Error | null = null;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      // Check effectiveDeadline before each attempt
      if (Date.now() >= effectiveDeadline) {
        logger.warn({ projectSlug, attempt }, "120s effectiveDeadline reached, stopping retries");
        break;
      }

      const page = await this.context.newPage();
      const quests: NormalizedQuest[] = [];

      try {
        logger.info({ url, projectSlug, attempt: attempt + 1 }, "Starting scan");

        // Global navigation gate: max one page.goto to zealy.io every 800ms + jitter
        await defaultNavigationGate.waitForTurn();

        const pageLoadStart = Date.now();

        await page.goto(url, {
          waitUntil: "domcontentloaded",
          timeout: env.SCRAPER_TIMEOUT,
        });
        const pageLoadDuration = Date.now() - pageLoadStart;
        logger.debug({ url, projectSlug, pageLoadDuration }, "Page loaded");

        // Wait for quest content using selector (replaces networkidle)
        let networkIdleStart = Date.now();
        try {
          await this.waitForQuestContent(page);
          const networkIdleDuration = Date.now() - networkIdleStart;
          logger.debug({ url, projectSlug, networkIdleDuration }, "Quest content ready (selector wait)");
        } catch {
          const networkIdleDuration = Date.now() - networkIdleStart;
          logger.warn({ url, projectSlug, networkIdleDuration }, "Selector wait timeout, continuing anyway");
        }

        // Scroll to load more
        const scrollStart = Date.now();
        await this.scrollToLoadMore(page, projectId);
        const scrollDuration = Date.now() - scrollStart;
        logger.debug({ url, projectSlug, scrollDuration }, "Scroll to load more completed");

        // Extract anchors using multiple strategies
        let anchorData: AnchorData[] = [];

        // Strategy 1: Direct anchor extraction
        const strategy1Start = Date.now();
        try {
          const result = await page.evaluate(EXTRACT_ANCHORS_SCRIPT);
          anchorData = (result as AnchorData[]) ?? [];
          logger.debug({ strategy: "direct-anchor", count: anchorData.length, duration: Date.now() - strategy1Start }, "Direct anchor extraction completed");
        } catch (evalError) {
          const msg = evalError instanceof Error ? evalError.message : String(evalError);
          logger.warn({ error: msg, projectSlug }, "Strategy 1 failed: direct anchor extraction");
        }

        // Strategy 2: Quest card extraction (if strategy 1 found nothing)
        if (anchorData.length === 0) {
          const strategy2Start = Date.now();
          try {
            const result = await page.evaluate(EXTRACT_QUEST_CARDS_SCRIPT);
            anchorData = (result as AnchorData[]) ?? [];
            logger.debug({ strategy: "quest-cards", count: anchorData.length, duration: Date.now() - strategy2Start }, "Quest card extraction completed");
          } catch (evalError) {
            const msg = evalError instanceof Error ? evalError.message : String(evalError);
            logger.warn({ error: msg, projectSlug }, "Strategy 2 failed: quest card extraction");
          }
        }

        // Strategy 3: Locked quest extraction (aria-disabled="true" or data-disabled="true")
        const strategy3Start = Date.now();
        try {
          const result = await page.evaluate(EXTRACT_LOCKED_QUESTS_SCRIPT);
          const lockedQuests = (result as AnchorData[]) ?? [];
          logger.debug({ strategy: "locked-quests", count: lockedQuests.length, duration: Date.now() - strategy3Start }, "Locked quest extraction completed");
          // Merge locked quests with anchor data, avoiding duplicates by ID
          const existingIds = new Set(anchorData.map(a => a.id));
          for (const locked of lockedQuests) {
            if (!existingIds.has(locked.id)) {
              anchorData.push(locked);
            } else {
              // If already exists, update the locked status if the existing one wasn't locked
              const existing = anchorData.find(a => a.id === locked.id);
              if (existing && !existing.isLocked && locked.isLocked) {
                existing.isLocked = true;
              }
            }
          }
        } catch (evalError) {
          const msg = evalError instanceof Error ? evalError.message : String(evalError);
          logger.warn({ error: msg, projectSlug }, "Strategy 3 failed: locked quest extraction");
        }

        logger.info({ count: anchorData.length, projectSlug }, "Found quest anchors after all strategies");

        if (anchorData.length === 0) {
          logger.warn({ projectSlug, url }, "No quest anchors found - page may have changed structure or blocked");
          const title = await page.title().catch(() => "unknown");
          logger.debug({ title, projectSlug }, "Page title");

          // Dump some page content for debugging
          const bodyText = await page.locator('body').textContent().catch(() => "");
          logger.debug({ bodyText: bodyText?.substring(0, 1000), projectSlug }, "Page body preview");
        }

        for (const data of anchorData) {
          try {
            const quest = this.buildQuestFromData(data, projectSlug, projectName);
            if (quest) {
              quests.push(quest);
            }
          } catch (error) {
            logger.warn({ error }, "Failed to extract quest from anchor");
          }
        }

        const result = this.evaluateScanResult(quests, previousQuestCount);

        // If result is suspicious, don't retry
        if (result.status === "suspicious") {
          logger.info({ projectSlug, ...result, duration: Date.now() - startTime }, "Scan completed (suspicious, no retry)");
          return result;
        }

        logger.info({ projectSlug, ...result, duration: Date.now() - startTime }, "Scan completed");
        return result;
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error));

        // Check if error is transient (retryable)
        const errorMsg = lastError.message;
        const isTransient =
          errorMsg.includes("Timeout") ||
          errorMsg.includes("net::ERR_") ||
          errorMsg.includes("has been closed") ||
          errorMsg.includes("Target crashed") ||
          errorMsg.includes("Navigation timeout") ||
          errorMsg.includes("Protocol error") ||
          errorMsg.includes("Session closed");

        await page.close().catch(() => {});

        if (!isTransient || attempt >= maxRetries) {
          // Non-transient error or max retries reached
          logger.error({ error: lastError.message, attempt: attempt + 1, maxRetries, isTransient }, "Scan failed, not retrying");
          break;
        }

        // Exponential backoff with jitter: base 1000ms * 2^attempt + random 0-1000ms
        const baseDelay = 1000 * Math.pow(2, attempt);
        const jitter = Math.random() * 1000;
        const delay = baseDelay + jitter;

        logger.warn({ error: lastError.message, attempt: attempt + 1, maxRetries, delay: Math.round(delay) }, "Transient error, retrying...");
        await new Promise(resolve => setTimeout(resolve, delay));

        // Check effectiveDeadline after wait
        if (Date.now() >= effectiveDeadline) {
          logger.warn({ projectSlug }, "120s effectiveDeadline reached after wait, stopping retries");
          break;
        }

        continue;
      } finally {
        if (!page.isClosed()) {
          await page.close().catch(() => {});
        }
      }
    }

    // All retries exhausted or non-transient error
    const errorMessage = lastError?.message ?? "Unknown error after retries";
      logger.error({ error: errorMessage, projectSlug }, "Scan failed after retries exhausted");
    return {
      quests: [],
      newQuests: [],
      questsFound: 0,
      newQuestsFound: 0,
      reappearedQuests: [],
      reappearedQuestsFound: 0,
      status: "failed",
      errorMessage,
    };
  }

  private async waitForQuestContent(page: Page): Promise<void> {
    // Quick check first - don't wait long if content is already there
    try {
      const hasAnchors = await page.evaluate(() => {
        return document.querySelectorAll('a[href*="/questboard/"]').length > 0;
      });
      if (hasAnchors) {
        logger.debug("Questboard anchors already present");
        return;
      }
    } catch {
      // Continue to wait
    }

    // Wait for questboard anchors with 15s timeout (replaces 20s networkidle)
    try {
      await page.waitForSelector('a[href*="/questboard/"]', {
        timeout: 15000,
        state: "attached",
      });

      logger.debug("Found questboard anchors via waitForSelector");
      return;
    } catch (err) {
      logger.warn({ error: err instanceof Error ? err.message : String(err) },
        "Timed out waiting for questboard anchors via selector");
    }

    // Fallback: wait a bit and try anyway
    logger.warn({ projectSlug: "" },
      "Quest anchors not found with selector, falling back to time-based wait");
    await page.waitForTimeout(3000);
  }

  private async scrollToLoadMore(page: Page, projectId?: string): Promise<void> {
    logger.debug("Starting scroll to load more content");

    let previousAnchorCount = 0;
    let noGrowthCount = 0;
    let totalScrollTime = 0;
    const maxScrollTime = env.SCRAPER_MAX_SCROLL_MS ?? 15000;

    while (totalScrollTime < maxScrollTime) {
      // Check if page is closed
      if (page.isClosed()) {
        logger.debug("Page closed, stopping scroll");
        break;
      }

      const currentAnchorCount = await page.evaluate(() => {
        return document.querySelectorAll('a[href*="/questboard/"]').length;
      });

      if (currentAnchorCount === previousAnchorCount) {
        noGrowthCount++;
        if (noGrowthCount >= 3) {
          logger.debug({ anchorCount: currentAnchorCount }, "No anchor growth for 3 consecutive steps, stopping scroll");
          break;
        }
      } else {
        noGrowthCount = 0;
        previousAnchorCount = currentAnchorCount;
        logger.debug({ anchorCount: currentAnchorCount }, "Anchor count grew");
      }

      // Scroll to bottom
      await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));

      // Wait for anchor count to increase OR 1500ms timeout (whichever comes first)
      const stepStart = Date.now();
      const stepTimeout = 1500;
      try {
        await page.waitForFunction(
          (prevCount) => {
            return document.querySelectorAll('a[href*="/questboard/"]').length > prevCount;
          },
          previousAnchorCount,
          { timeout: stepTimeout }
        );
        logger.debug("Anchor count increased after scroll");
      } catch {
        // Timeout waiting for growth - continue loop, noGrowthCount will be incremented on next iteration
        logger.debug({ waitedMs: Date.now() - stepStart }, "No anchor growth within step timeout");
      }

      totalScrollTime += Date.now() - stepStart;
    }

    // Completeness check: compare final anchor count with stored quest count
    if (projectId) {
      try {
        const { prisma } = await import("../database/prisma.js");
        const storedQuestCount = await prisma.quest.count({ where: { projectId } });
        if (storedQuestCount > 0 && previousAnchorCount < storedQuestCount) {
          logger.warn({ projectId, anchorCount: previousAnchorCount, storedQuestCount },
            "Final anchor count lower than stored quests, doing extra scroll pass");

          // One extra scroll pass
          await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
          await page.waitForTimeout(1500);

          const finalAnchorCount = await page.evaluate(() => {
            return document.querySelectorAll('a[href*="/questboard/"]').length;
          });

          if (finalAnchorCount < storedQuestCount) {
            logger.warn({ projectId, anchorCount: finalAnchorCount, storedQuestCount },
              "Still missing quests after extra scroll pass");
          } else {
            logger.info({ projectId, anchorCount: finalAnchorCount, storedQuestCount },
              "Extra scroll pass recovered missing quests");
          }
        }
      } catch (error) {
        logger.debug({ error }, "Could not perform completeness check");
      }
    }

    logger.debug({ anchorCount: previousAnchorCount, totalScrollTime }, "Finished scrolling");
  }

  private buildQuestFromData(
    data: AnchorData,
    projectSlug: string,
    projectName: string
  ): NormalizedQuest | null {
    // For locked quests, the ID is in the data.id field (not from anchor)
    // For unlocked quests, use the existing anchor-based extraction
    let questId: string | null = null;
    let questUrl: string;

    if (data.isLocked) {
      // Locked quest: ID is in the element's id attribute
      questId = data.id;
      // Construct the quest URL from the project slug and quest ID
      // Format: https://zealy.io/cw/{projectSlug}/questboard/{sprintId}/{questId}
      // We don't have sprintId, so use a placeholder or try to extract from href if available
      if (data.href && data.href.includes("/questboard/")) {
        questUrl = new URL(data.href, "https://zealy.io").href;
      } else {
        // Fallback: construct URL pattern
        questUrl = `https://zealy.io/cw/${projectSlug}/questboard/${questId}`;
      }
    } else {
      // Unlocked quest: use anchor-based extraction
      const mockAnchor = this.createMockAnchor(data);

      if (!isQuestAnchor(mockAnchor)) {
        return null;
      }

      questId = extractQuestIdFromAnchor(mockAnchor) || this.extractQuestIdFromHref(data.href);
      if (!questId) {
        return null;
      }
      questUrl = new URL(data.href, "https://zealy.io").href;
    }

    if (!questId) {
      return null;
    }

    const questName = this.extractQuestNameFromHtml(data.innerHTML, data.innerText);
    const reward = this.extractRewardFromText(data.innerText, data.parentText || "");

    return {
      questId,
      projectSlug,
      projectName,
      questName,
      questUrl,
      reward,
      detectedAt: new Date(),
    };
  }

  private createMockAnchor(data: AnchorData): HTMLAnchorElement {
    return {
      id: data.id,
      href: data.href,
      innerHTML: data.innerHTML,
      innerText: data.innerText,
      textContent: data.innerText,
      tagName: "A",
      querySelector: () => null,
      querySelectorAll: () => [],
    } as unknown as HTMLAnchorElement;
  }

  private extractQuestIdFromHref(href: string): string | null {
    const url = new URL(href, "https://zealy.io");
    const segments = url.pathname.split("/").filter(Boolean);

    // Look for quest-like segments
    for (let i = segments.length - 1; i >= 0; i--) {
      const seg = segments[i];
      if (seg.length > 0 && seg !== "questboard" && seg !== "quests") {
        return seg;
      }
    }

    return segments.at(-1) ?? null;
  }

  private extractQuestNameFromHtml(innerHTML: string, innerText: string): string {
    const strategies = [
      () => this.extractFromVisibleText(innerText),
      () => this.extractFromHeading(innerHTML),
      () => this.extractFromTitleClass(innerHTML),
    ];

    for (const strategy of strategies) {
      const name = strategy();
      if (name && name.trim().length > 0 && name.trim() !== "Unnamed Quest") {
        return this.decodeHtmlEntities(name.trim());
      }
    }

    return "Unnamed Quest";
  }

  private decodeHtmlEntities(text: string): string {
  return text
    .replace(/&nbsp;/g, " ")
    .replace(/&/g, "&")
    .replace(/</g, "<")
    .replace(/>/g, ">")
    .replace(/"/g, '"')
    .replace(/'/g, "'")
    .replace(/&apos;/g, "'")
    .trim();
  }


  private extractFromHeading(html: string): string | null {
    const headingMatch = html.match(/<h[1-4][^>]*>([^<]+)<\/h[1-4]>/i);
    if (headingMatch) {
      const text = headingMatch[1].trim();
      if (this.isValidQuestName(text)) {
        return text;
      }
    }
    return null;
  }

  private extractFromTitleClass(html: string): string | null {
    const titleMatch = html.match(/class="[^"]*(?:title|name|quest)[^"]*"[^>]*>([^<]+)</i);
    if (titleMatch) {
      const text = titleMatch[1].trim();
      if (this.isValidQuestName(text)) {
        return text;
      }
    }
    return null;
  }

  private extractFromVisibleText(text: string): string | null {
    const trimmed = text.trim();
    if (trimmed && this.isValidQuestName(trimmed)) {
      return trimmed;
    }
    return null;
  }

  private isValidQuestName(text: string): boolean {
    const trimmed = text.trim();
    if (trimmed.length === 0) return false;
    if (trimmed.length > 200) return false;

    const lower = trimmed.toLowerCase();
    const invalidPatterns = [
      /^\d+(\.\d+)?\s*(xp|points?)$/i,
      /^(claim|complete|start|open|view)$/i,
      /^(home|dashboard|quests?|categories?|leaderboard)$/i,
      /^(xp|reward|points?)\s*:/i,
    ];

    return !invalidPatterns.some((pattern) => pattern.test(lower));
  }

  private extractRewardFromText(text: string, parentText: string = ""): string | null {
    const combinedText = text + " " + parentText;
    // Try pattern with space: "100 XP" or "100 xp"
    let xpMatch = combinedText.match(/(\d+(?:,\d{3})*(?:\.\d+)?)\s*xp/i);
    if (xpMatch) {
      return xpMatch[1].replace(/,/g, "") + " XP";
    }
    // Try pattern without space: "Xp100" or "XP100" or "xp100"
    xpMatch = combinedText.match(/xp\s*(\d+(?:,\d{3})*(?:\.\d+)?)/i);
    if (xpMatch) {
      return xpMatch[1].replace(/,/g, "") + " XP";
    }
    return null;
  }

  private evaluateScanResult(quests: NormalizedQuest[], previousQuestCount: number): ScanResult {
    if (previousQuestCount > 0 && quests.length === 0) {
      return {
        quests,
        newQuests: [],
        questsFound: 0,
        newQuestsFound: 0,
        reappearedQuests: [],
        reappearedQuestsFound: 0,
        status: "suspicious",
        errorMessage: "Zero quests found - possible scraping issue or bot detection",
      };
    }

    if (
      previousQuestCount > 0 &&
      quests.length / previousQuestCount < env.MIN_EXPECTED_QUEST_RATIO
    ) {
      return {
        quests,
        newQuests: [],
        questsFound: quests.length,
        newQuestsFound: 0,
        reappearedQuests: [],
        reappearedQuestsFound: 0,
        status: "suspicious",
        errorMessage: `Quest count dropped significantly: ${previousQuestCount} -> ${quests.length}`,
      };
    }

    return {
      quests,
      newQuests: [],
      questsFound: quests.length,
      newQuestsFound: 0,
      reappearedQuests: [],
      reappearedQuestsFound: 0,
      status: "completed",
    };
  }
}

export async function createScraper(): Promise<ZealyQuestScraper> {
  const scraper = new ZealyQuestScraper();
  await scraper.initialize();
  return scraper;
}