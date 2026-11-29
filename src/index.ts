import { connectDatabase, disconnectDatabase } from "./database/prisma.js";
import { createBot, startBot, stopBot } from "./bot/bot.js";
import { schedulerService } from "./services/scheduler-service.js";
import { scanService } from "./services/scan-service.js";
import { closeSharedBrowser } from "./scraper/zealy-scraper.js";
import { createLogger } from "./utils/logger.js";

const logger = createLogger("main");

async function main() {
  logger.info("Starting Zealy Quest Tracker...");

  await connectDatabase();

  const bot = createBot();

  await startBot(bot);

  schedulerService.start();

  const shutdown = async (signal: string) => {
    logger.info({ signal }, "Shutting down...");

    // 1. Stop scheduler (no new scans will start)
    schedulerService.stop();

    // 2. Wait for in-flight scans to complete (max 10s)
    const maxWaitMs = 10_000;
    const startWait = Date.now();
    while (Date.now() - startWait < maxWaitMs) {
      if (!scanService.hasInFlightScans()) {
        logger.debug("All in-flight scans completed");
        break;
      }
      await new Promise(resolve => setTimeout(resolve, 500));
    }
    if (scanService.hasInFlightScans()) {
      logger.warn("Timeout waiting for in-flight scans to complete");
    } else {
      logger.debug("In-flight scan wait period complete");
    }

    // 3. Close shared browser
    await closeSharedBrowser();

    // 4. Stop bot
    await stopBot(bot);

    // 5. Disconnect database
    await disconnectDatabase();

    process.exit(0);
  };

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

main().catch((error) => {
  logger.error({ error }, "Fatal error");
  process.exit(1);
});