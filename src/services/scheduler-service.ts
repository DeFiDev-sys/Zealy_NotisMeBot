import { projectService } from "./project-service";
import { scanService } from "./scan-service";
import { notificationService } from "./notification-service";
import { questService } from "./quest-service";
import { prisma } from "../database/prisma";
import { createLogger } from "../utils/logger";
import { env } from "../config/env";
import { createScanSemaphore } from "../utils/semaphore";
import { defaultNavigationGate } from "../utils/navigation-gate";

const logger = createLogger("scheduler-service");

let schedulerInterval: NodeJS.Timeout | null = null;

// Tick every 5 seconds for responsive scheduling
const TICK_MS = env.SCHEDULER_TICK_MS ?? 5000;

// Semaphore for max concurrent scans (clamped to 3)
const scanSemaphore = createScanSemaphore(env.MAX_CONCURRENT_SCANS);

export interface SchedulerService {
  start(): void;
  stop(): void;
  triggerScan(projectId: string): Promise<void>;
}

interface ScanResultSummary {
  projectId: string;
  projectName: string;
  projectSlug: string;
  scanned: boolean;
  questsFound: number;
  newQuests: number;
  error?: string;
}

/** Check if project is due for scan using start-to-start scheduling with jitter */
function isDue(project: {
  lastScanStartedAt: Date | null;
  scanIntervalSeconds: number;
  effectiveIntervalSec: number | null;
}): boolean {
  if (!project.lastScanStartedAt) return true;

  const effectiveInterval = project.effectiveIntervalSec ?? project.scanIntervalSeconds;
  const intervalMs = effectiveInterval * 1000;
  // Add ±10% jitter to prevent thundering herd
  const jitterFactor = 0.9 + Math.random() * 0.2; // 0.9 to 1.1
  const jitteredIntervalMs = intervalMs * jitterFactor;

  return Date.now() - new Date(project.lastScanStartedAt).getTime() >= jitteredIntervalMs;
}

async function sendRedropNotifications(projectId: string, projectName: string, projectSlug: string) {
  // Load QuestDrop rows for the project with notified=false and droppedAt within the last 7 days
  const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);

  const drops = await prisma.questDrop.findMany({
    where: {
      projectId,
      notified: false,
      droppedAt: { gte: sevenDaysAgo },
    },
    include: {
      quest: {
        select: {
          questId: true,
          questName: true,
          questUrl: true,
          reward: true,
          dropCount: true,
        },
      },
    },
    orderBy: { droppedAt: "asc" },
  });

  if (drops.length === 0) return;

  // Build drop info with cadence calculation
  const dropInfos = await Promise.all(
    drops.map(async (drop) => {
      const quest = drop.quest;
      const gapMs = Number(drop.gapMs);

      // Calculate cadence from median of last 5 gaps
      let cadence: string | undefined;
      let nextExpectedAt: Date | undefined;

      if (quest && quest.dropCount >= 2) {
        // Get last 5 drops for this quest
        const allDrops = await prisma.questDrop.findMany({
          where: { questId: quest.questId },
          orderBy: { droppedAt: "asc" },
          take: 5,
        });

        if (allDrops.length >= 2) {
          const gaps = allDrops.map((d, i) => {
            if (i === 0) return Number(d.gapMs); // First drop uses gap from firstDetectedAt
            return Number(d.gapMs);
          }).slice(1); // Skip first gap (from firstDetectedAt)

          if (gaps.length >= 2) {
            const sortedGaps = [...gaps].sort((a, b) => a - b);
            const medianGap = sortedGaps[Math.floor(sortedGaps.length / 2)];

            if (medianGap >= 18 * 60 * 60 * 1000 && medianGap <= 30 * 60 * 60 * 1000) {
              cadence = "daily (18-30h)";
            } else if (medianGap >= 5.5 * 24 * 60 * 60 * 1000 && medianGap <= 8.5 * 24 * 60 * 60 * 1000) {
              cadence = "weekly (5.5-8.5d)";
            } else if (medianGap >= 26 * 24 * 60 * 60 * 1000 && medianGap <= 35 * 24 * 60 * 60 * 1000) {
              cadence = "monthly (26-35d)";
            } else {
              const hours = Math.floor(medianGap / 3600000);
              if (hours >= 24) {
                cadence = `about every ${Math.floor(hours / 24)}d`;
              } else {
                cadence = `about every ${hours}h`;
              }
            }

            nextExpectedAt = new Date(drop.droppedAt.getTime() + medianGap);
          }
        }
      }

      return {
        questId: quest.questId,
        questName: quest.questName,
        questUrl: quest.questUrl,
        reward: quest.reward,
        droppedAt: drop.droppedAt,
        previousDropAt: drop.previousDropAt,
        absentMs: Number(drop.absentMs),
        gapMs,
        dropCount: quest.dropCount,
        cadence,
        nextExpectedAt,
      };
    })
  );

  // Guard against board-wide events: if more than 10 quests drop in one scan
  if (dropInfos.length > 10) {
    // Still record all, but send ONE summary message with count plus first 10
    logger.warn({ projectId, count: dropInfos.length }, "Board-wide event detected: many quests dropped at once");
  }

  if (!env.NOTIFY_REDROPS) {
    logger.info({ projectId, count: dropInfos.length }, "Redrop notifications disabled (NOTIFY_REDROPS=false)");
    return;
  }

  // Send notification
  const result = await notificationService.broadcastDrops(projectName, projectSlug, dropInfos);

  // Log notification
  await notificationService.logNotification(
    projectId,
    `Redrop notification: ${result.sent} sent, ${result.failed} failed`,
    result.sent > 0 ? "SENT" : "FAILED",
    result.failed > 0 ? "Some chats failed" : undefined
  );

  // Mark as notified only if at least one chat received it
  if (result.sent > 0) {
    const dropIds = drops.map((d) => d.id);
    await prisma.questDrop.updateMany({
      where: { id: { in: dropIds } },
      data: { notified: true },
    });
  }
}

async function processProject(project: {
  id: string;
  projectName: string;
  projectSlug: string;
  notifyOnInitialScan: boolean;
  questCount: number;
}): Promise<ScanResultSummary> {
  if (scanService.isScanning(project.id)) {
    logger.debug({ projectId: project.id }, "Scan already in progress, skipping");
    return { projectId: project.id, projectName: project.projectName, projectSlug: project.projectSlug, scanned: false, questsFound: 0, newQuests: 0, error: "Already scanning" };
  }

  try {
    const result = await scanService.scanProject(project.id);

    const isInitialScan = project.questCount === 0;
    const shouldNotify = !isInitialScan || project.notifyOnInitialScan;

    // Filter: only notify about quests discovered at least 0.2s ago
    const minDiscoveryAgeMs = 200;
    const now = new Date();
    const recentlyDiscovered = result.newQuests.filter(
      (quest) => now.getTime() - (quest.detectedAt?.getTime() ?? now.getTime()) >= minDiscoveryAgeMs
    );
    const skippedCount = result.newQuests.length - recentlyDiscovered.length;

    if (recentlyDiscovered.length > 0) {
      if (shouldNotify) {
        // Use broadcastNewQuests to send to ALL chats
        const broadcastResult = await notificationService.broadcastNewQuests(
          project.projectName,
          project.projectSlug,
          recentlyDiscovered
        );

        // Mark quests notificationSent only if at least one chat received it
        if (broadcastResult.sent > 0) {
          await prisma.quest.updateMany({
            where: { questId: { in: recentlyDiscovered.map((q) => q.questId) } },
            data: { notificationSent: true },
          });
        }

        if (skippedCount > 0) {
          await notificationService.logNotification(
            project.id,
            `New quests: ${recentlyDiscovered.map((q) => q.questName).join(", ")} (${skippedCount} delayed)`,
            "SENT"
          );
        } else {
          await notificationService.logNotification(
            project.id,
            `New quests: ${recentlyDiscovered.map((q) => q.questName).join(", ")}`,
            "SENT"
          );
        }
      } else {
        // Initial scan - don't notify, but mark as sent to avoid future notifications
        await prisma.quest.updateMany({
          where: { questId: { in: recentlyDiscovered.map((q) => q.questId) } },
          data: { notificationSent: true },
        });
        logger.info({ projectId: project.id, projectName: project.projectName }, "Initial scan completed, notifications skipped (notifyOnInitialScan=false)");
      }
    } else {
      logger.debug({ projectId: project.id }, "No recent new quests to notify (all discovered within 200ms)");
    }

    // Send redrop notifications after scan completes
    if (result.status === "completed" && !isInitialScan) {
      await sendRedropNotifications(project.id, project.projectName, project.projectSlug);
    }

    return { projectId: project.id, projectName: project.projectName, projectSlug: project.projectSlug, scanned: true, questsFound: result.questsFound, newQuests: result.newQuestsFound };
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : "Unknown error";
    logger.error({ error: errorMessage, projectId: project.id }, "Failed to process project");

    const owner = await prisma.telegramOwner.findFirst();
    if (owner) {
      await notificationService.logNotification(
        project.id,
        `Scan failed: ${errorMessage}`,
        "FAILED",
        errorMessage
      );
    }

    return { projectId: project.id, projectName: project.projectName, projectSlug: project.projectSlug, scanned: true, questsFound: 0, newQuests: 0, error: errorMessage };
  }
}

async function sendCycleSummary(results: ScanResultSummary[]) {
  const owner = await prisma.telegramOwner.findFirst();
  if (!owner) return;

  const scannedProjects = results.filter(r => r.scanned);

  if (scannedProjects.length === 0) {
    return;
  }

  const totalNew = scannedProjects.reduce((sum, r) => sum + r.newQuests, 0);
  const hasErrors = scannedProjects.some(r => r.error);

  if (totalNew === 0 && !hasErrors) {
    return;
  }

  const totalQuests = scannedProjects.reduce((sum, r) => sum + r.questsFound, 0);

  const lines = [
    `📊 <b>Scheduled Scan Complete</b>`,
    `⏰ ${new Date().toLocaleTimeString()}`,
    ``,
    `Projects Scanned: ${scannedProjects.length}`,
    `Total Quests Found: ${totalQuests}`,
    `Total New Quests: ${totalNew}`,
    ``,
  ];

  for (const r of scannedProjects) {
    const status = r.error ? "❌" : (r.newQuests > 0 ? "🔔" : "✅");
    lines.push(`${status} ${r.projectName}: ${r.questsFound} quests, ${r.newQuests} new${r.error ? ` (${r.error})` : ""}`);
  }

  if (hasErrors) {
    lines.push(``, `⚠ Some scans had errors - check logs`);
  }

  const message = lines.join("\n");

  try {
    await notificationService.sendCycleSummaryNotification(owner.chatId, message);
  } catch (error) {
    logger.error({ error }, "Failed to send cycle summary notification");
  }
}

async function runScheduledScans() {
  // NO isRunning barrier - scans are managed by semaphore
  const cycleStart = Date.now();
  const results: ScanResultSummary[] = [];

  try {
    const projects = await projectService.findAll();
    const now = Date.now();

    const activeProjects = projects.filter(p => p.isActive);
    const dueProjects = activeProjects.filter(p => isDue(p));
    const notDueProjects = activeProjects.filter(p => !isDue(p));
    const pausedProjects = projects.filter(p => !p.isActive);

    logger.debug({
      activeProjects: activeProjects.length,
      dueProjects: dueProjects.length,
      notDueProjects: notDueProjects.length,
      pausedProjects: pausedProjects.length,
      totalProjects: projects.length
    }, "Scheduler tick");

    // Add not-due/paused projects to results
    for (const project of notDueProjects) {
      results.push({
        projectId: project.id,
        projectName: project.projectName,
        projectSlug: project.projectSlug,
        scanned: false,
        questsFound: 0,
        newQuests: 0,
        error: "Not due"
      });
    }
    for (const project of pausedProjects) {
      results.push({
        projectId: project.id,
        projectName: project.projectName,
        projectSlug: project.projectSlug,
        scanned: false,
        questsFound: 0,
        newQuests: 0,
        error: "Paused"
      });
    }

    if (dueProjects.length === 0) {
      logger.debug("No projects due for scan");
      await sendCycleSummary(results);
      return;
    }

    // Start scans immediately for all due projects via semaphore
    // NO staggering - navigation gate handles politeness
    const scanPromises = dueProjects.map((project) => {
      return withSemaphore(scanSemaphore, async () => {
        logger.info({ projectId: project.id, projectName: project.projectName }, "Starting scheduled scan");
        return processProject({
          id: project.id,
          projectName: project.projectName,
          projectSlug: project.projectSlug,
          notifyOnInitialScan: project.notifyOnInitialScan,
          questCount: project.questCount,
        });
      });
    });

    const settled = await Promise.allSettled(scanPromises);

    for (const outcome of settled) {
      if (outcome.status === "fulfilled") {
        results.push(outcome.value);
      } else {
        logger.error({ error: outcome.reason }, "Scan promise rejected");
        results.push({
          projectId: "unknown",
          projectName: "unknown",
          projectSlug: "unknown",
          scanned: true,
          questsFound: 0,
          newQuests: 0,
          error: outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason)
        });
      }
    }

    const duration = Date.now() - cycleStart;
    logger.info({ duration, projectsScanned: results.filter(r => r.scanned).length }, "Scheduler tick completed");

    const sortedResults = [...results].sort((a, b) => a.projectName.localeCompare(b.projectName));
    await sendCycleSummary(sortedResults);
  } catch (error) {
    logger.error({ error }, "Scheduler tick failed");
  }
}

/** Helper to run function with semaphore */
async function withSemaphore<T>(semaphore: ReturnType<typeof createScanSemaphore>, fn: () => Promise<T>): Promise<T> {
  const release = await semaphore.acquire();
  try {
    return await fn();
  } finally {
    release();
  }
}

export const schedulerService: SchedulerService = {
  start() {
    if (schedulerInterval) {
      logger.warn("Scheduler already started");
      return;
    }

    logger.info(`Starting scheduler with ${TICK_MS / 1000}s tick, max ${env.MAX_CONCURRENT_SCANS} concurrent scans`);

    runScheduledScans();
    schedulerInterval = setInterval(runScheduledScans, TICK_MS);
  },

  stop() {
    if (schedulerInterval) {
      clearInterval(schedulerInterval);
      schedulerInterval = null;
      logger.info("Scheduler stopped");
    }
  },

  async triggerScan(projectId: string) {
    const project = await projectService.findById(projectId);
    if (!project) {
      throw new Error("Project not found");
    }
    return withSemaphore(scanSemaphore, async () => {
      await processProject({
        id: project.id,
        projectName: project.projectName,
        projectSlug: project.projectSlug,
        notifyOnInitialScan: project.notifyOnInitialScan,
        questCount: project.questCount,
      });
    });
  },
};