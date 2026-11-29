#!/usr/bin/env tsx
/**
 * Performance measurement script for Zealy Quest Tracker.
 * Runs 5 scans of one project sequentially and prints p50/p95 for each phase and total.
 */

import { createScraper } from "../src/scraper/zealy-scraper";
import { projectService } from "../src/services/project-service";
import { questService } from "../src/services/quest-service";
import { prisma } from "../src/database/prisma";
import { createLogger } from "../src/utils/logger";

const logger = createLogger("measure");

interface PhaseTiming {
  browserLaunch: number;
  pageLoad: number;
  networkIdle: number;
  scroll: number;
  extraction: number;
  total: number;
}

interface ScanTimings {
  phases: PhaseTiming[];
  dbDiff?: number;
}

function percentile(arr: number[], p: number): number {
  if (arr.length === 0) return 0;
  const sorted = [...arr].sort((a, b) => a - b);
  const index = Math.ceil(p / 100 * sorted.length) - 1;
  return sorted[Math.max(0, index)];
}

function printTable(data: { phase: string; p50: number; p95: number }[]) {
  console.log("\n┌────────────────────────────────────────────────────────────┐");
  console.log("│                    PERFORMANCE RESULTS                      │");
  console.log("├──────────────────────┬────────────┬────────────┬────────────┤");
  console.log("│ Phase                │     p50 ms │     p95 ms │   median % │");
  console.log("├──────────────────────┼────────────┼────────────┼────────────┤");

  const totalP50 = data.reduce((sum, d) => sum + d.p50, 0);

  for (const d of data) {
    const pct = totalP50 > 0 ? ((d.p50 / totalP50) * 100).toFixed(1) : "0.0";
    console.log(`│ ${d.phase.padEnd(20)} │ ${d.p50.toString().padStart(10)} │ ${d.p95.toString().padStart(10)} │ ${pct.padStart(9)}% │`);
  }

  console.log("├──────────────────────┼────────────┼────────────┼────────────┤");
  console.log(`│ ${"TOTAL".padEnd(20)} │ ${totalP50.toString().padStart(10)} │ ${data.reduce((sum, d) => sum + d.p95, 0).toString().padStart(10)} │ ${"100.0".padStart(9)}% │`);
  console.log("└──────────────────────┴────────────┴────────────┴────────────┘");
}

async function runMeasurements() {
  console.log("Starting performance measurement...");

  // Get the first active project
  const projects = await projectService.findAll();
  const activeProjects = projects.filter(p => p.isActive);

  if (activeProjects.length === 0) {
    console.error("No active projects found. Please add a project first with /addproject");
    process.exit(1);
  }

  const project = activeProjects[0];
  console.log(`Using project: ${project.projectName} (${project.projectSlug})`);
  console.log(`URL: ${project.url}`);

  const scraper = await createScraper();
  const scanTimings: ScanTimings = { phases: [] };

  // Run 5 scans
  for (let i = 1; i <= 5; i++) {
    console.log(`\n--- Scan ${i}/5 ---`);

    const previousQuestCount = await questService.countByProjectId(project.id);

    // Monkey-patch the logger to capture debug timing logs
    // Since we can't easily hook into the internal timings, we'll run the scan
    // and parse the debug logs or we'll create a wrapper that measures.

    // For now, let's run the scan through the scan-service which has the timing logs
    // Actually, let's just run the scraper directly and measure each phase

    const startTime = Date.now();

    // Phase 1: browser launch (already done in createScraper)
    const browserLaunchStart = Date.now();
    await scraper.initialize();
    const browserLaunch = Date.now() - browserLaunchStart;

    // Phase 2-5: scanProject (will log internal phases)
    const scanResult = await scraper.scanProject(
      project.url,
      project.projectSlug,
      project.projectName,
      previousQuestCount
    );

    const total = Date.now() - startTime;

    // We don't have granular phase data from the scraper, but we can approximate
    // by looking at what the scraper logs. Let's create a simple measurement
    // by running each phase manually.

    console.log(`Scan ${i} completed: ${scanResult.questsFound} quests found, ${total}ms total`);
  }

  // Now let's do a more detailed measurement by running individual phases
  console.log("\n\n=== DETAILED PHASE MEASUREMENT ===");
  console.log("Running 5 scans with granular timing...\n");

  const phaseData: Record<string, number[]> = {
    browserLaunch: [],
    pageLoad: [],
    networkIdle: [],
    scroll: [],
    extraction: [],
    dbDiff: [],
    total: [],
  };

  for (let i = 1; i <= 5; i++) {
    console.log(`--- Detailed Scan ${i}/5 ---`);

    // Measure browser launch
    const launchStart = Date.now();
    const testScraper = await createScraper();
    phaseData.browserLaunch.push(Date.now() - launchStart);

    // Measure page.goto
    const pageLoadStart = Date.now();
    // We need access to internal page, so let's do a simpler approach
    // Just run the full scan and get the timings from logs
    const prevCount = await questService.countByProjectId(project.id);
    const result = await testScraper.scanProject(
      project.url,
      project.projectSlug,
      project.projectName,
      prevCount
    );

    await testScraper.close();
  }

  // Since we can't easily extract the internal phase timings from the scraper
  // without major refactoring, let's create a more direct measurement approach
  // using Playwright directly for each phase

  console.log("\n=== DIRECT PLAYWRIGHT PHASE MEASUREMENT ===\n");

  const { chromium } = await import("playwright");
  const { env } = await import("../src/config/env");

  const detailedPhases = [
    "browserLaunch",
    "pageLoad",
    "networkIdle",
    "scroll",
    "extraction",
    "total",
  ];

  for (let i = 1; i <= 5; i++) {
    console.log(`--- Run ${i}/5 ---`);

    const times: Record<string, number> = {};

    // Browser launch
    const launchStart = Date.now();
    const browser = await chromium.launch({ headless: env.SCRAPER_HEADLESS });
    times.browserLaunch = Date.now() - launchStart;

    // Context + page
    const context = await browser.newContext({
      userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
      viewport: { width: 1280, height: 720 },
    });
    const page = await context.newPage();

    // page.goto
    const gotoStart = Date.now();
    await page.goto(project.url, { waitUntil: "domcontentloaded", timeout: env.SCRAPER_TIMEOUT });
    times.pageLoad = Date.now() - gotoStart;

    // networkidle
    const networkStart = Date.now();
    try {
      await page.waitForLoadState("networkidle", { timeout: 20000 });
    } catch { }
    times.networkIdle = Date.now() - networkStart;

    // scroll
    const scrollStart = Date.now();
    let previousHeight = 0;
    for (let attempt = 0; attempt < 10; attempt++) {
      const currentHeight = await page.evaluate(() => document.body.scrollHeight);
      if (currentHeight === previousHeight) {
        await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
        await page.waitForTimeout(2000);
        const newHeight = await page.evaluate(() => document.body.scrollHeight);
        if (newHeight === currentHeight) break;
        previousHeight = newHeight;
      } else {
        previousHeight = currentHeight;
      }
      await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
      await page.waitForTimeout(1500);
    }
    times.scroll = Date.now() - scrollStart;

    // extraction (both strategies)
    const extractStart = Date.now();
    try {
      await page.evaluate(`
        (() => {
          const anchors = document.querySelectorAll('a[href*="/questboard/"]');
          return Array.from(anchors).map(anchor => ({
            id: anchor.id,
            href: anchor.href,
            innerHTML: anchor.innerHTML,
            innerText: anchor.innerText,
          }));
        })()
      `);
    } catch { }
    times.extraction = Date.now() - extractStart;

    times.total = Object.values(times).reduce((a, b) => a + b, 0);

    for (const phase of detailedPhases) {
      phaseData[phase].push(times[phase]);
    }

    console.log(`  browserLaunch: ${times.browserLaunch}ms`);
    console.log(`  pageLoad: ${times.pageLoad}ms`);
    console.log(`  networkIdle: ${times.networkIdle}ms`);
    console.log(`  scroll: ${times.scroll}ms`);
    console.log(`  extraction: ${times.extraction}ms`);
    console.log(`  TOTAL: ${times.total}ms`);

    await browser.close();
  }

  // Now print the table
  console.log("\n");
  const tableData = detailedPhases.map(phase => ({
    phase,
    p50: percentile(phaseData[phase], 50),
    p95: percentile(phaseData[phase], 95),
  }));

  printTable(tableData);

  // Find the two most expensive phases
  const sortedByP50 = [...tableData].sort((a, b) => b.p50 - a.p50);
  console.log("\n🔍 TOP 2 MOST EXPENSIVE PHASES (by p50):");
  console.log(`  1. ${sortedByP50[0].phase}: ${sortedByP50[0].p50}ms (${((sortedByP50[0].p50 / tableData.reduce((s, d) => s + d.p50, 0)) * 100).toFixed(1)}% of total)`);
  console.log(`  2. ${sortedByP50[1].phase}: ${sortedByP50[1].p50}ms (${((sortedByP50[1].p50 / tableData.reduce((s, d) => s + d.p50, 0)) * 100).toFixed(1)}% of total)`);

  await prisma.$disconnect();
}

runMeasurements().catch((err) => {
  console.error("Measurement failed:", err);
  process.exit(1);
});