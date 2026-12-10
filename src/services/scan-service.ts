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

async function processQuests(quests: ScanResult["quests"], projectId: string) {
  const newQuests: ScanResult["quests"] = [];

  for (const quest of quests) {
    const existing = await questService.findByQuestId(quest.questId);

    if (existing) {
      await questService.updateLastSeen(quest.questId);
    } else {
      const created = await questService.createMany([quest], projectId);
      if (created.length > 0) {
        newQuests.push(...created);
      }
    }
  }

  return newQuests;
}

/**
 * Adjust project interval based on scan result (politeness/safety).
 * - On suspicious/failed/non-200: double interval up to 10 min, alert once
 * - On clean: increment counter, halve back toward configured after 3 clean scans
 */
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

      let newQuests: typeof result.quests = [];
      let newQuestsFound = 0;

      if (result.status === "completed") {
        const dbDiffStart = Date.now();
        const newQuestObjects = await processQuests(result.quests, projectId);
        const dbDiffDuration = Date.now() - dbDiffStart;
        logger.debug({ projectId, dbDiffDuration }, "DB diff completed");
        newQuests = newQuestObjects;
        newQuestsFound = newQuestObjects.length;
      }

      const finalResult: ScanResult = {
        ...result,
        newQuests,
        newQuestsFound,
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
        { projectId, questsFound: result.questsFound, newQuestsFound, totalDuration: Date.now() - scanStart },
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