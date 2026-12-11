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
  reappearedQuests: number;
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

async function processProject(project: {
  id: string;
  projectName: string;
  projectSlug: string;
  notifyOnInitialScan: boolean;
  questCount: number;
}): Promise<ScanResultSummary> {
  if (scanService.isScanning(project.id)) {
    logger.debug({ projectId: project.id }, "Scan already in progress, skipping");
    return { projectId: project.id, projectName: project.projectName, projectSlug: project.projectSlug, scanned: false, questsFound: 0, newQuests: 0, reappearedQuests: 0, error: "Already scanning" };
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
      const owner = await prisma.telegramOwner.findFirst();
      if (owner) {
        if (shouldNotify) {
          await notificationService.sendNewQuestsNotification(
            owner.chatId,
            project.projectName,
            project.projectSlug,
            recentlyDiscovered
          );

          for (const quest of recentlyDiscovered) {
            await questService.markNotificationSent(quest.questId);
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
          for (const quest of recentlyDiscovered) {
            await questService.markNotificationSent(quest.questId);
          }
          logger.info({ projectId: project.id, projectName: project.projectName }, "Initial scan completed, notifications skipped (notifyOnInitialScan=false)");
        }
      } else {
        logger.warn({ projectId: project.id }, "No Telegram owner found; new quests saved but not notified");
      }
    } else {
      logger.debug({ projectId: project.id }, "No recent new quests to notify (all discovered within 200ms)");
    }

    // Handle reappeared quests notification
    if (result.reappearedQuests && result.reappearedQuests.length > 0) {
      const owner = await prisma.telegramOwner.findFirst();
      if (owner) {
        if (shouldNotify) {
          await notificationService.sendReappearedQuestsNotification(
            owner.chatId,
            project.projectName,
            project.projectSlug,
            result.reappearedQuests
          );

          for (const quest of result.reappearedQuests) {
            await questService.markNotificationSent(quest.questId);
          }

          await notificationService.logNotification(
            project.id,
            `Reappeared quests: ${result.reappearedQuests.map((q) => q.questName).join(", ")}`,
            "SENT"
          );
        } else {
          for (const quest of result.reappearedQuests) {
            await questService.markNotificationSent(quest.questId);
          }
          logger.info({ projectId: project.id, projectName: project.projectName }, "Reappeared quests found but notifications skipped (notifyOnInitialScan=false)");
        }
      } else {
        logger.warn({ projectId: project.id }, "No Telegram owner found; reappeared quests saved but not notified");
      }
    }

    return { projectId: project.id, projectName: project.projectName, projectSlug: project.projectSlug, scanned: true, questsFound: result.questsFound, newQuests: result.newQuestsFound, reappearedQuests: result.reappearedQuestsFound ?? 0 };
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

    return { projectId: project.id, projectName: project.projectName, projectSlug: project.projectSlug, scanned: true, questsFound: 0, newQuests: 0, reappearedQuests: 0, error: errorMessage };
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
  const totalReappeared = scannedProjects.reduce((sum, r) => sum + r.reappearedQuests, 0);
  const hasErrors = scannedProjects.some(r => r.error);

  if (totalNew === 0 && totalReappeared === 0 && !hasErrors) {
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
    `Total Reappeared Quests: ${totalReappeared}`,
    ``,
  ];

  for (const r of scannedProjects) {
    const status = r.error ? "❌" : (r.newQuests > 0 || r.reappearedQuests > 0 ? "🔔" : "✅");
    lines.push(`${status} ${r.projectName}: ${r.questsFound} quests, ${r.newQuests} new, ${r.reappearedQuests} reappeared${r.error ? ` (${r.error})` : ""}`);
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
        reappearedQuests: 0,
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
        reappearedQuests: 0,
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
          reappearedQuests: 0,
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