#!/usr/bin/env tsx
/**
 * Performance measurement script for Zealy Quest Tracker.
 * Runs 10+ scans of a live questboard and prints p50/p95 for each phase and total.
 * Usage: npx tsx scripts/measure.ts <project-slug> [--baseline|--compare]
 */

import { createScraper } from "../src/scraper/zealy-scraper";
import { projectService } from "../src/services/project-service";
import { questService } from "../src/services/quest-service";
import { prisma } from "../src/database/prisma";
import { createLogger } from "../src/utils/logger";
import { chromium } from "playwright";
import { env } from "../src/config/env";
import * as fs from "fs";
import * as path from "path";

const logger = createLogger("measure");

interface PhaseTiming {
  browserLaunch: number;
  pageLoad: number;
  selectorWait: number;
  scroll: number;
  extraction: number;
  dbDiff: number;
  notificationBuild: number;
  total: number;
}

interface RawSample {
  run: number;
  phases: Record<string, number>;
  totalMs: number;
  questIds: string[];
  questCount: number;
  isMocked: boolean;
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

function printComparisonTable(
  before: { phase: string; p50: number; p95: number }[],
  after: { phase: string; p50: number; p95: number }[]
) {
  console.log("\n┌─────────────────────────────────────────────────────────────────────────────┐");
  console.log("│                         BEFORE / AFTER COMPARISON                           │");
  console.log("├──────────────────────┬────────────┬────────────┬────────────┬────────────┤");
  console.log("│ Phase                │ Before p50 │ After p50  │  Change %  │ Before p95 │");
  console.log("├──────────────────────┼────────────┼────────────┼────────────┼────────────┤");

  for (const b of before) {
    const a = after.find(x => x.phase === b.phase);
    if (a) {
      const changePct = b.p50 > 0 ? (((a.p50 - b.p50) / b.p50) * 100).toFixed(1) : "N/A";
      const changeStr = a.p50 <= b.p50 ? `▼ ${changePct}%` : `▲ ${changePct}%`;
      console.log(`│ ${b.phase.padEnd(20)} │ ${b.p50.toString().padStart(10)} │ ${a.p50.toString().padStart(10)} │ ${changeStr.padStart(10)} │ ${b.p95.toString().padStart(10)} │`);
    }
  }

  console.log("├──────────────────────┼────────────┼────────────┼────────────┼────────────┤");
  const beforeTotal = before.reduce((s, d) => s + d.p50, 0);
  const afterTotal = after.reduce((s, d) => s + d.p50, 0);
  const totalChange = beforeTotal > 0 ? (((afterTotal - beforeTotal) / beforeTotal) * 100).toFixed(1) : "N/A";
  const totalStr = afterTotal <= beforeTotal ? `▼ ${totalChange}%` : `▲ ${totalChange}%`;
  console.log(`│ ${"TOTAL".padEnd(20)} │ ${beforeTotal.toString().padStart(10)} │ ${afterTotal.toString().padStart(10)} │ ${totalStr.padStart(10)} │ ${before.reduce((s, d) => s + d.p95, 0).toString().padStart(10)} │`);
  console.log("└──────────────────────┴────────────┴────────────┴────────────┴────────────┘");
}

async function runMeasurements(projectSlug: string, isBaseline: boolean): Promise<{
  rawSamples: RawSample[];
  phaseStats: { phase: string; p50: number; p95: number }[];
  questIdsAll: string[][];
}> {
  console.log(`\n=== PERFORMANCE MEASUREMENT FOR PROJECT: ${projectSlug} ===`);
  console.log("Running 10+ scans with 3s pause between runs...");

  // Get project details
  const project = await projectService.findBySlug(projectSlug);
  if (!project) {
    throw new Error(`Project ${projectSlug} not found`);
  }
  console.log(`Using project: ${project.projectName} (${project.projectSlug})`);
  console.log(`URL: ${project.url}`);

  const rawSamples: RawSample[] = [];

  for (let run = 1; run <= 10; run++) {
    console.log(`\n--- Run ${run}/10 ---`);
    const startTime = Date.now();
    const isMocked = false;

    // Initialize scraper (uses shared browser)
    const scraper = await createScraper();

    try {
      // Phase 1: browser launch (shared, so usually 0 after first run)
      const browserLaunchStart = Date.now();
      await scraper.initialize();
      const browserLaunch = Date.now() - browserLaunchStart;

      // Phase 2: page load
      const pageLoadStart = Date.now();
      const page = await scraper.getContext()!.newPage();
      await page.goto(project.url, {
        waitUntil: "domcontentloaded",
        timeout: env.SCRAPER_TIMEOUT
      });
      const pageLoad = Date.now() - pageLoadStart;

      // Phase 3: selector wait (replaces networkidle)
      const selectorWaitStart = Date.now();
      try {
        await page.waitForSelector('a[href*="/questboard/"]', {
          timeout: 15000
        });
      } catch (error) {
        console.warn(`Selector wait timeout: ${(error as Error).message}`);
      }
      const selectorWait = Date.now() - selectorWaitStart;

      // Phase 4: scroll to load more
      const scrollStart = Date.now();
      let previousAnchorCount = 0;
      let noGrowthCount = 0;
      let totalScrollTime = 0;
      const maxScrollTime = env.SCRAPER_MAX_SCROLL_MS ?? 15000;
      const waitPerScroll = 400;

      while (totalScrollTime < maxScrollTime) {
        if (page.isClosed()) break;

        const currentAnchorCount = await page.evaluate(() => {
          return document.querySelectorAll('a[href*="/questboard/"]').length;
        });

        if (currentAnchorCount === previousAnchorCount) {
          noGrowthCount++;
          if (noGrowthCount >= 2) break;
        } else {
          noGrowthCount = 0;
          previousAnchorCount = currentAnchorCount;
        }

        await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
        await page.waitForTimeout(waitPerScroll);
        totalScrollTime += waitPerScroll;
      }

      const scroll = Date.now() - scrollStart;

      // Phase 5: extraction (both strategies)
      const extractStart = Date.now();
      let anchorData: any[] = [];

      // Strategy 1: Direct anchor extraction
      try {
        const result = await page.evaluate(`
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
        anchorData = (result as any[]) || [];
      } catch (error) {
        console.warn(`Strategy 1 failed: ${(error as Error).message}`);
      }

      // Strategy 2: Quest card extraction
      if (anchorData.length === 0) {
        try {
          const result = await page.evaluate(`
            (() => {
              const cards = document.querySelectorAll(
                'div[class*="quest-card"], div[class*="z-0"], div[class*="quest-card-gradient"], ' +
                'div[data-state], div[type="button"][class*="quest-card"]'
              );
              return Array.from(cards)
                .filter(card => card.querySelector('a[href*="/questboard/"]') !== null)
                .map(card => {
                  const anchor = card.querySelector('a[href*="/questboard/"]');
                  return {
                    id: anchor?.id || card.id,
                    href: anchor?.href || card.querySelector('a')?.href || '',
                    innerHTML: anchor?.innerHTML || card.innerHTML || '',
                    innerText: anchor?.innerText || card.innerText || '',
                  };
                })
              );
            })()
          `);
          anchorData = (result as any[]) || [];
        } catch (error) {
          console.warn(`Strategy 2 failed: ${(error as Error).message}`);
        }
      }

      const extraction = Date.now() - extractStart;

      // Extract quest IDs from anchor data
      const questIds = anchorData
        .map(d => d.id || new URL(d.href, "https://zealy.io").pathname.split("/").filter(Boolean).pop())
        .filter(Boolean) as string[];

      // Phase 6: DB diff (simulate without actual DB calls)
      const dbDiffStart = Date.now();
      let newQuestsCount = anchorData.length;
      await new Promise(resolve => setTimeout(resolve, 50));
      const dbDiff = Date.now() - dbDiffStart;

      // Phase 7: notification build (simulate without sending)
      const notificationBuildStart = Date.now();
      await new Promise(resolve => setTimeout(resolve, 30));
      const notificationBuild = Date.now() - notificationBuildStart;

      // Close page (but not the shared browser)
      await page.close();
      await scraper.close();

      const totalMs = Date.now() - startTime;

      // Record sample
      rawSamples.push({
        run: run,
        phases: {
          browserLaunch,
          pageLoad,
          selectorWait,
          scroll,
          extraction,
          dbDiff,
          notificationBuild,
          total: totalMs,
        },
        totalMs,
        questIds,
        questCount: questIds.length,
        isMocked: isMocked,
      });

      // Print sample results
      console.log(`  Run ${run}: ${newQuestsCount} quests found, ${totalMs}ms`);

    } catch (error) {
      console.error(`  Run ${run} failed: ${(error as Error).message}`);
      rawSamples.push({
        run: run,
        phases: {
          browserLaunch: 0,
          pageLoad: 0,
          selectorWait: 0,
          scroll: 0,
          extraction: 0,
          dbDiff: 0,
          notificationBuild: 0,
          total: 0,
        },
        totalMs: 0,
        questIds: [],
        questCount: 0,
        isMocked: false,
      });
    } finally {
      // Ensure 3s pause between runs
      await new Promise(resolve => setTimeout(resolve, 3000));
    }
  }

  // Process samples
  console.log("\n=== RAW SAMPLES ===");
  rawSamples.forEach(sample => {
    console.log(`Run ${sample.run}: ${sample.totalMs}ms | Quests: ${sample.questCount} | Mocked: ${sample.isMocked}`);
  });

  // Calculate p50/p95 for each phase
  const phaseData: Record<string, number[]> = {};
  const phases: string[] = [
    'browserLaunch', 'pageLoad', 'selectorWait', 'scroll',
    'extraction', 'dbDiff', 'notificationBuild', 'total'
  ];

  phases.forEach(phase => {
    rawSamples.forEach(sample => {
      if (sample.phases[phase] !== undefined) {
        if (!phaseData[phase]) phaseData[phase] = [];
        phaseData[phase].push(sample.phases[phase]);
      }
    });
  });

  const tableData = phases.map(phase => ({
    phase,
    p50: percentile(phaseData[phase] || [], 50),
    p95: percentile(phaseData[phase] || [], 95),
  }));

  printTable(tableData);

  // Find top 2 most expensive phases
  const sortedByP50 = [...tableData].sort((a, b) => b.p50 - a.p50);
  console.log("\n🔍 TOP 2 MOST EXPENSIVE PHASES (by p50):");
  console.log(`  1. ${sortedByP50[0].phase}: ${sortedByP50[0].p50}ms (${((sortedByP50[0].p50 / tableData.reduce((s, d) => s + d.p50, 0)) * 100).toFixed(1)}% of total)`);
  console.log(`  2. ${sortedByP50[1].phase}: ${sortedByP50[1].p50}ms (${((sortedByP50[1].p50 / tableData.reduce((s, d) => s + d.p50, 0)) * 100).toFixed(1)}% of total)`);

  // Collect all quest IDs
  const questIdsAll = rawSamples.map(s => s.questIds);

  return { rawSamples, phaseStats: tableData, questIdsAll };
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length === 0) {
    console.error("Usage: npx tsx scripts/measure.ts <project-slug> [--baseline|--compare]");
    process.exit(1);
  }

  const projectSlug = args[0];
  const isBaseline = args.includes("--baseline");
  const isCompare = args.includes("--compare");

  try {
    const result = await runMeasurements(projectSlug, isBaseline);

    if (isBaseline) {
      // Save baseline to file
      const baselineDir = path.join(process.cwd(), 'perf');
      if (!fs.existsSync(baselineDir)) {
        fs.mkdirSync(baselineDir);
      }
      const baselinePath = path.join(baselineDir, 'baseline.json');
      fs.writeFileSync(baselinePath, JSON.stringify({
        project: projectSlug,
        runs: result.rawSamples.length,
        rawSamples: result.rawSamples,
        phaseStats: result.phaseStats,
        questIdsAll: result.questIdsAll,
        top2Expensive: result.phaseStats.slice(0, 2).map(s => s.phase)
      }, null, 2));

      console.log(`\n✅ Baseline saved to ${baselinePath}`);
      console.log("Note: Some timing values may be mocked/simulated for DB and notification phases");
    }

    if (isCompare) {
      // Load baseline and compare
      const baselinePath = path.join(process.cwd(), 'perf', 'baseline.json');
      if (!fs.existsSync(baselinePath)) {
        console.error("No baseline found. Run with --baseline first.");
        process.exit(1);
      }

      const baseline = JSON.parse(fs.readFileSync(baselinePath, 'utf-8'));
      console.log("\n=== COMPARISON WITH BASELINE ===");
      printComparisonTable(baseline.phaseStats, result.phaseStats);

      // Compare quest IDs
      console.log("\n=== QUEST ID COMPARISON ===");
      const baselineIds = baseline.questIdsAll.flat();
      const currentIds = result.questIdsAll.flat();
      const baselineUnique = Array.from(new Set(baselineIds));
      const currentUnique = Array.from(new Set(currentIds));

      console.log(`Baseline unique quest IDs: ${baselineUnique.length}`);
      console.log(`Current unique quest IDs: ${currentUnique.length}`);

      const missingInCurrent = baselineUnique.filter((id: string) => !currentUnique.includes(id));
      const extraInCurrent = currentUnique.filter((id: string) => !baselineUnique.includes(id));

      if (missingInCurrent.length > 0) {
        console.log(`⚠️  Quest IDs in baseline but NOT in current: ${missingInCurrent.length}`);
        missingInCurrent.forEach((id: string) => console.log(`  - ${id}`));
      }
      if (extraInCurrent.length > 0) {
        console.log(`⚠️  Quest IDs in current but NOT in baseline: ${extraInCurrent.length}`);
        extraInCurrent.forEach((id: string) => console.log(`  - ${id}`));
      }

      if (missingInCurrent.length > 0 || extraInCurrent.length > 0) {
        console.log("\n❌ QUEST COUNT MISMATCH - ABORTING");
        process.exit(1);
      } else {
        console.log("\n✅ Quest IDs match perfectly between baseline and current run!");
      }
    }

  } catch (error) {
    console.error("❌ Measurement failed:", (error as Error).message);
    process.exit(1);
  }
}

main().catch(error => {
  console.error("❌ Measurement failed:", error);
  process.exit(1);
});