import { prisma } from "../database/prisma";
import { ScanResult, NormalizedQuest, ProjectWithStats } from "../types";
import { createScraper, ZealyQuestScraper } from "../scraper/zealy-scraper";
import { questService } from "./quest-service";
import { projectService } from "./project-service";
import { notificationService } from "./notification-service";
import { createLogger } from "../utils/logger";
import { env } from "../config/env";
import { detectRedrops } from "./redrop-detector";

const logger = createLogger("scan-service");

const scanLocks = new Map<string, boolean>();

export interface ScanService {
  scanProject(projectId: string): Promise<ScanResult>;
  isScanning(projectId: string): boolean;
  hasInFlightScans(): boolean;
}

export interface QuestForRedrop {
  questId: string;
  questName: string;
  questUrl: string;
  reward: string | null;
  lastSeenAt: Date;
  firstDetectedAt: Date;
  lastDroppedAt: Date | null;
  dropCount: number;
}

async function processQuests(quests: ScanResult["quests"], projectId: string): Promise<NormalizedQuest[]> {
  // Extract quest IDs for batch query
  const questIds = quests.map((q) => q.questId);

  // Single findMany for all quests in this scan
  const existingQuests = await prisma.quest.findMany({
    where: { questId: { in: questIds } },
    select: {
      questId: true,
      questName: true,
      questUrl: true,
      reward: true,
      lastSeenAt: true,
      firstDetectedAt: true,
      lastDroppedAt: true,
      dropCount: true,
    },
  });

  // Map existing quests by questId for in-memory classification
  const existingMap = new Map(
    existingQuests.map((q) => [q.questId, q])
  );

  // Get project info for minAbsenceMs calculation
  const project = await projectService.findById(projectId);

  // Calculate minAbsenceMs = max(REDROP_MIN_ABSENCE_MINUTES, 3 * project's effective scan interval)
  const minAbsenceMs = Math.max(
    Number(env.REDROP_MIN_ABSENCE_MINUTES ?? 30) * 60 * 1000,
    3 * (project?.effectiveIntervalSec ?? project?.scanIntervalSeconds ?? 300) * 1000
  );

  // Classify new vs existing in memory
  const newQuests: typeof quests = [];
  const existingQuestObjects: QuestForRedrop[] = [];

  for (const quest of quests) {
    const existing = existingMap.get(quest.questId);

    if (existing) {
      // Existing quest - check if it's a redrop using lastSeenAt BEFORE update
      existingQuestObjects.push({
        questId: existing.questId,
        questName: existing.questName,
        questUrl: existing.questUrl,
        reward: existing.reward,
        lastSeenAt: existing.lastSeenAt,
        firstDetectedAt: existing.firstDetectedAt,
        lastDroppedAt: existing.lastDroppedAt,
        dropCount: existing.dropCount,
      });
    } else {
      // New quest
      newQuests.push(quest);
    }
  }

  // Run redrop detection on existing quests using lastSeenAt values BEFORE this scan
  let redropQuests: QuestForRedrop[] = [];
  if (existingQuestObjects.length > 0 && project?.lastCompletedScanAt) {
    redropQuests = await detectRedrops({
      existingQuests: existingQuestObjects,
      prevCompletedScanAt: project.lastCompletedScanAt,
      now: new Date(),
      minAbsenceMs,
    });
  }

  // Create new quests in batch with skipDuplicates
  if (newQuests.length > 0) {
    const created = await prisma.quest.createManyAndReturn({
      data: newQuests.map((q) => ({
        questId: q.questId,
        projectId,
        questName: q.questName,
        questUrl: q.questUrl,
        reward: q.reward,
        firstDetectedAt: q.detectedAt ?? new Date(),
        lastSeenAt: q.detectedAt ?? new Date(),
        notificationSent: false,
      })),
      skipDuplicates: true,
    });

    // Filter to only those actually created (handle race condition)
    const createdIds = new Set(created.map((c) => c.questId));
    const reallyNewQuests = newQuests.filter((q) => createdIds.has(q.questId));

    // Log new quest notification for first scan only
    if (reallyNewQuests.length > 0) {
      // New quests keep existing "new quest" behavior - send notification
      const owner = await prisma.telegramOwner.findFirst();
      if (owner) {
        await notificationService.sendNewQuestsNotification(
          owner.chatId,
          project!.projectName,
          project!.projectSlug,
          reallyNewQuests.map((q) => ({
            questId: q.questId,
            projectSlug: project!.projectSlug,
            projectName: project!.projectName,
            questName: q.questName,
            questUrl: q.questUrl,
            reward: q.reward,
            detectedAt: new Date(),
          }))
        );
        for (const quest of reallyNewQuests) {
          await questService.markNotificationSent(quest.questId);
        }
      }
    }
  }

  // Update existing quests and record redrops in batch
  if (redropQuests.length > 0) {
    const now = new Date();

    // Update Quest rows: lastDroppedAt = now, dropCount + 1
    await prisma.$executeRaw`
      UPDATE "Quest"
      SET "lastDroppedAt" = ${now}, "dropCount" = "dropCount" + 1
      WHERE "questId" IN (${redropQuests.map((q) => q.questId)})
    `;

    // Create QuestDrop rows in batch
    const dropRows = redropQuests.map((q) => ({
      questId: q.questId,
      projectId,
      droppedAt: now,
      lastSeenBeforeAt: q.lastSeenAt,
      previousDropAt: q.lastDroppedAt ?? q.firstDetectedAt,
      absentMs: BigInt((project!.lastCompletedScanAt ?? now).getTime() - q.lastSeenAt.getTime()),
      gapMs: BigInt(now.getTime() - (q.lastDroppedAt?.getTime() ?? q.firstDetectedAt.getTime())),
      notified: false,
    }));

    await prisma.questDrop.createMany({
      data: dropRows,
      skipDuplicates: true,
    });

    // Return redrop quests for notification
    return redropQuests.map((q) => ({
      questId: q.questId,
      projectSlug: project!.projectSlug,
      projectName: project!.projectName,
      questName: q.questName,
      questUrl: q.questUrl,
      reward: q.reward,
      detectedAt: now,
    }));
  }

  return [];
}

/**
 * Adjust project interval based on scan result (politeness/safety).
 * - On suspicious/failed/non-200: double interval up to 10 min, alert once
 * - On clean: increment counter, halve back toward configured after 3 clean scans
 */
async function adjustProjectInterval(projectId: string, result: ScanResult, project: ProjectWithStats) {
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

      let newQuests: NormalizedQuest[] = [];

      if (result.status === "completed") {
        const dbDiffStart = Date.now();
        const newQuestObjects = await processQuests(result.quests, projectId);
        const dbDiffDuration = Date.now() - dbDiffStart;
        logger.debug({ projectId, dbDiffDuration }, "DB diff completed");
        newQuests = newQuestObjects;
      }

      const newQuestsFound = newQuests.length;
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

      // ONLY update lastCompletedScanAt on COMPLETED scans
      if (result.status === "completed") {
        await prisma.project.update({
          where: { id: projectId },
          data: {
            lastCompletedScanAt: scanStartedAt,
          },
        });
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