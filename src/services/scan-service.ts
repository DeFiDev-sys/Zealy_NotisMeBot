import { prisma } from "../database/prisma";
import { ScanResult } from "../types";
import { createScraper, ZealyQuestScraper } from "../scraper/zealy-scraper";
import { questService } from "./quest-service";
import { projectService } from "./project-service";
import { notificationService } from "./notification-service";
import { createLogger } from "../utils/logger";
import { env } from "../config/env";

const logger = createLogger("scan-service");
const scanLocks = new Map<string, boolean>();

export interface ScanService {
  scanProject(projectId: string): Promise<ScanResult>;
  isScanning(projectId: string): boolean;
  hasInFlightScans(): boolean;
}

interface ProcessedQuestsResult {
  newQuests: ScanResult["quests"];
  reappearedQuests: ScanResult["quests"];
}

async function getPreviousScanQuestIds(projectId: string): Promise<Set<string>> {
  const previousScan = await prisma.scan.findFirst({
    where: { projectId, status: "COMPLETED" },
    orderBy: { completedAt: "desc" },
    select: { id: true },
  });

  if (!previousScan) {
    return new Set();
  }

  const scanQuests = await prisma.scanQuest.findMany({
    where: { scanId: previousScan.id },
    select: { questId: true },
  });

  return new Set(scanQuests.map((sq) => sq.questId));
}

async function saveScanQuestIds(scanId: string, projectId: string, questIds: string[]): Promise<void> {
  if (questIds.length === 0) return;

  await prisma.scanQuest.createMany({
    data: questIds.map((questId) => ({
      scanId,
      questId,
      projectId,
    })),
    skipDuplicates: true,
  });
}

async function processQuests(
  quests: ScanResult["quests"],
  projectId: string,
  scanId: string
): Promise<ProcessedQuestsResult> {
  const newQuests: ScanResult["quests"] = [];
  const reappearedQuests: ScanResult["quests"] = [];

  // Get quest IDs from the previous completed scan
  const previousScanQuestIds = await getPreviousScanQuestIds(projectId);

  // Get project to know the scan interval
  const project = await projectService.findById(projectId);
  const scanIntervalSec = project?.scanIntervalSeconds ?? 300;
  // Allow 2x scan interval as buffer before considering a quest truly "missing"
  const missingThresholdMs = scanIntervalSec * 2 * 1000;

  // Current scan quest IDs
  const currentScanQuestIds = new Set(quests.map((q) => q.questId));

  for (const quest of quests) {
    const existing = await questService.findByQuestId(quest.questId);

    if (existing) {
      // Check if this is a reappearance: quest was in previous scan but not in the one before that
      // (i.e., it disappeared between scans and now came back)
      const wasInPreviousScan = previousScanQuestIds.has(quest.questId);

      if (!wasInPreviousScan) {
        // Quest is in current scan but was NOT in previous scan
        // Verify it was genuinely missing by checking lastSeenAt
        const timeSinceLastSeen = Date.now() - new Date(existing.lastSeenAt).getTime();

        if (timeSinceLastSeen > missingThresholdMs) {
          // Quest was genuinely missing for more than 2 scan intervals = real reappearance
          reappearedQuests.push(quest);
          logger.info({
            questId: quest.questId,
            questName: quest.questName,
            timeSinceLastSeen: Math.round(timeSinceLastSeen / 1000),
            threshold: Math.round(missingThresholdMs / 1000)
          }, "Quest reappeared after being genuinely missing");
        } else {
          // Quest was seen recently (within 2 scan intervals) = scraping hiccup, not a real reappearance
          logger.debug({
            questId: quest.questId,
            questName: quest.questName,
            timeSinceLastSeen: Math.round(timeSinceLastSeen / 1000),
            threshold: Math.round(missingThresholdMs / 1000)
          }, "Quest not in previous scan but lastSeenAt is recent - likely scraping hiccup, not reappearance");
        }
      } else {
        logger.debug({ questId: quest.questId }, "Quest was in previous scan, continuing");
      }

      // Update last seen
      await questService.updateLastSeen(quest.questId);
    } else {
      // Quest not found in DB - brand new quest
      const created = await questService.createMany([quest], projectId);
      if (created.length > 0) {
        newQuests.push(...created);
      }
    }
  }

  // Save current scan quest IDs for next scan's comparison
  await saveScanQuestIds(scanId, projectId, Array.from(currentScanQuestIds));

  return { newQuests, reappearedQuests };
}

async function adjustProjectInterval(projectId: string, result: ScanResult, project: any) {
  const maxIntervalSec = 10 * 60; // 10 minutes
  const configuredInterval = project.scanIntervalSeconds || 300;
  const currentEffective = project.effectiveIntervalSec ?? configuredInterval;
  const consecutiveClean = project.consecutiveCleanScans ?? 0;

  const isProblematic =
    result.status === "suspicious" ||
    result.status === "failed" ||
    (result.errorMessage && (result.errorMessage.includes("400") || result.errorMessage.includes("403") || result.errorMessage.includes("429") || result.errorMessage.includes("500") || result.errorMessage.includes("502") || result.errorMessage.includes("503") || result.errorMessage.includes("504")));

  if (isProblematic) {
    // Double the effective interval, cap at 10 minutes
    const newInterval = Math.min(currentEffective * 2, maxIntervalSec);

    if (newInterval !== currentEffective) {
      await projectService.setEffectiveInterval(projectId, newInterval);
      await projectService.resetCleanScans(projectId);

      // Send ONE Telegram alert
      const owner = await prisma.telegramOwner.findFirst();
      if (owner) {
        await notificationService.logNotification(
          projectId,
          `⚠️ Scan issue detected: ${result.errorMessage || result.status}. Interval doubled to ${Math.round(newInterval/60)}m`,
          "SENT"
        );
        await notificationService.sendNewQuestsNotification(
          owner.chatId,
          project.projectName,
          project.projectSlug,
          [{
            questId: "alert",
            projectSlug: project.projectSlug,
            projectName: project.projectName,
            questName: `Scan Alert: ${result.status}`,
            questUrl: project.url,
            reward: null,
            detectedAt: new Date()
          }]
        );
      }

      logger.warn({ projectId, oldInterval: currentEffective, newInterval }, "Interval doubled due to scan issue");
    }
  } else {
    // Clean scan - increment counter
    await projectService.incrementCleanScans(projectId);
    const newCleanCount = consecutiveClean + 1;

    if (newCleanCount >= 3 && currentEffective > configuredInterval) {
      // Halve back toward configured value
      const newInterval = Math.max(Math.floor(currentEffective / 2), configuredInterval);
      await projectService.setEffectiveInterval(projectId, newInterval);
      await projectService.resetCleanScans(projectId);

      logger.info({ projectId, oldInterval: currentEffective, newInterval }, "Interval halved after 3 clean scans");
    }
  }
}

export const scanService: ScanService = {
  isScanning(projectId: string): boolean {
    return scanLocks.get(projectId) === true;
  },

  hasInFlightScans(): boolean {
    for (const [, locked] of scanLocks) {
      if (locked) return true;
    }
    return false;
  },

  async scanProject(projectId: string): Promise<ScanResult> {
    if (scanLocks.get(projectId)) {
      throw new Error("Scan already in progress for this project");
    }

    const project = await projectService.findById(projectId);
    if (!project) {
      throw new Error("Project not found");
    }

    if (!project.isActive) {
      throw new Error("Project is paused");
    }

    // Acquire lock - everything after this must be in try/finally
    scanLocks.set(projectId, true);

    // Record scan start time for scheduling (start-to-start)
    const scanStartedAt = new Date();
    await projectService.updateLastScanStarted(projectId, scanStartedAt);

    let scanRecord: { id: string } | null = null;
    let scraper: ZealyQuestScraper | null = null;

    // 120s deadline
    const deadline = Date.now() + 120_000;

    try {
      scanRecord = await prisma.scan.upsert({
        where: { projectId },
        create: {
          projectId,
          status: "PENDING",
          questsFound: 0,
          newQuestsFound: 0,
          startedAt: scanStartedAt,
        },
        update: {
          status: "PENDING",
          questsFound: 0,
          newQuestsFound: 0,
          startedAt: scanStartedAt,
          completedAt: null,
          errorMessage: null,
        },
      });

      const previousQuestCount = await questService.countByProjectId(projectId);
      // Use shared scraper (does not close the shared browser)
      scraper = await createScraper();

      const scanStart = Date.now();
      const result = await scraper.scanProject(
        project.url,
        project.projectSlug,
        project.projectName,
        previousQuestCount,
        projectId,  // Pass projectId for completeness check
        deadline    // Pass deadline for timeout
      );

      const scanDuration = Date.now() - scanStart;
      logger.info({ projectId, scanDuration }, "Scraper scan completed");

      // Note: scraper.close() only closes the context, not the shared browser
      await scraper.close();

      let newQuests: ScanResult["quests"] = [];
      let reappearedQuests: ScanResult["quests"] = [];
      let newQuestsFound = 0;
      let reappearedQuestsFound = 0;

      if (result.status === "completed") {
        const dbDiffStart = Date.now();
        const processed = await processQuests(result.quests, projectId, scanRecord.id);
        const dbDiffDuration = Date.now() - dbDiffStart;
        logger.debug({ projectId, dbDiffDuration }, "DB diff completed");
        newQuests = processed.newQuests;
        reappearedQuests = processed.reappearedQuests;
        newQuestsFound = processed.newQuests.length;
        reappearedQuestsFound = processed.reappearedQuests.length;
      }

      const finalResult: ScanResult = {
        ...result,
        newQuests,
        newQuestsFound,
        reappearedQuests,
        reappearedQuestsFound,
      };

      // Map scraper status to DB scan status exhaustively
      let dbStatus: "COMPLETED" | "FAILED" | "SUSPICIOUS";
      switch (result.status) {
        case "completed":
          dbStatus = "COMPLETED";
          break;
        case "suspicious":
          dbStatus = "SUSPICIOUS";
          break;
        case "failed":
          dbStatus = "FAILED";
          break;
        default:
          // Exhaustive check - this will error at compile time if new status is added
          const _exhaustive: never = result.status;
          throw new Error(`Unknown scraper status: ${_exhaustive}`);
      }

      await prisma.scan.update({
        where: { id: scanRecord.id },
        data: {
          completedAt: new Date(),
          status: dbStatus,
          questsFound: result.questsFound,
          newQuestsFound,
          errorMessage: result.errorMessage,
        },
      });

      // Adjust interval based on result (politeness/safety)
      await adjustProjectInterval(projectId, result, project);

      await projectService.updateLastChecked(projectId);

      logger.info(
        { projectId, questsFound: result.questsFound, newQuestsFound, reappearedQuestsFound, totalDuration: Date.now() - scanStart },
        "Scan completed"
      );

      return finalResult;
    } catch (error) {
      // On error, still close the context but not the shared browser
      try {
        if (scraper != null) await scraper.close();
      } catch {
        // Ignore cleanup errors
      }

      const errorMessage = error instanceof Error ? error.message : "Unknown error";

      // Create a failed result for interval adjustment
      const failedResult: ScanResult = {
        quests: [],
        newQuests: [],
        questsFound: 0,
        newQuestsFound: 0,
        reappearedQuests: [],
        reappearedQuestsFound: 0,
        status: "failed",
        errorMessage,
      };
      await adjustProjectInterval(projectId, failedResult, project);

      if (scanRecord) {
        await prisma.scan.update({
          where: { id: scanRecord.id },
          data: {
            completedAt: new Date(),
            status: "FAILED",
            errorMessage,
          },
        });
      }

      // Update lastCheckedAt even on failure so scheduler doesn't retry immediately
      await projectService.updateLastChecked(projectId);

      logger.error({ projectId, error: errorMessage }, "Scan failed");
      throw error;
    } finally {
      scanLocks.delete(projectId);
    }
  },
};