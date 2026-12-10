import { z } from "zod";

const envSchema = z.object({
  TELEGRAM_BOT_TOKEN: z.string().min(1, "TELEGRAM_BOT_TOKEN is required"),
  OWNER_TELEGRAM_CHAT_ID: z.string().optional(),
  DATABASE_URL: z.string().default("file:./dev.db"),
  SCRAPER_HEADLESS: z.string().default("true"),
  SCRAPER_TIMEOUT: z.string().default("120000"),
  SCRAPER_RETRIES: z.string().default("3"),
  DEFAULT_SCAN_INTERVAL_SECONDS: z.string().default("300"),
  MIN_EXPECTED_QUEST_RATIO: z.string().default("0.25"),
  LOG_LEVEL: z.string().default("info"),
  MAX_CONCURRENT_SCANS: z.string().default("3"),
  // Scheduler settings
  SCHEDULER_TICK_MS: z.string().default("5000"),
  NAVIGATION_GATE_MS: z.string().default("800"),
  NAVIGATION_JITTER_MS: z.string().default("500"),
  // New optimization settings
  SCRAPER_BLOCK_RESOURCES: z.string().default("true"),
  SCRAPER_MAX_SCROLL_MS: z.string().default("15000"),
  // Redrop detection settings
  NOTIFY_REDROPS: z.string().default("true"),
  REDROP_MIN_ABSENCE_MINUTES: z.string().default("30"),
  REDROP_DRY_RUN: z.string().default("false"),
  NOTIFY_TIMEZONE: z.string().default("UTC"),
});

const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
  console.error("❌ Invalid environment variables:");
  console.error(parsed.error.flatten().fieldErrors);
  process.exit(1);
}

export const env = {
  TELEGRAM_BOT_TOKEN: parsed.data.TELEGRAM_BOT_TOKEN,
  OWNER_TELEGRAM_CHAT_ID: parsed.data.OWNER_TELEGRAM_CHAT_ID,
  DATABASE_URL: parsed.data.DATABASE_URL,
  SCRAPER_HEADLESS: parsed.data.SCRAPER_HEADLESS === "true",
  SCRAPER_TIMEOUT: parseInt(parsed.data.SCRAPER_TIMEOUT, 10),
  SCRAPER_RETRIES: parseInt(parsed.data.SCRAPER_RETRIES, 10),
  DEFAULT_SCAN_INTERVAL_SECONDS: parseInt(parsed.data.DEFAULT_SCAN_INTERVAL_SECONDS, 10),
  MIN_EXPECTED_QUEST_RATIO: parseFloat(parsed.data.MIN_EXPECTED_QUEST_RATIO),
  LOG_LEVEL: parsed.data.LOG_LEVEL,
  MAX_CONCURRENT_SCANS: Math.min(3, parseInt(parsed.data.MAX_CONCURRENT_SCANS, 10)),
  // Scheduler settings
  SCHEDULER_TICK_MS: parseInt(parsed.data.SCHEDULER_TICK_MS, 10),
  NAVIGATION_GATE_MS: parseInt(parsed.data.NAVIGATION_GATE_MS, 10),
  NAVIGATION_JITTER_MS: parseInt(parsed.data.NAVIGATION_JITTER_MS, 10),
  // New optimization settings
  SCRAPER_BLOCK_RESOURCES: parsed.data.SCRAPER_BLOCK_RESOURCES === "true",
  SCRAPER_MAX_SCROLL_MS: parseInt(parsed.data.SCRAPER_MAX_SCROLL_MS, 10),
  // Redrop detection settings
  NOTIFY_REDROPS: parsed.data.NOTIFY_REDROPS === "true",
  REDROP_MIN_ABSENCE_MINUTES: parseInt(parsed.data.REDROP_MIN_ABSENCE_MINUTES, 10),
  REDROP_DRY_RUN: parsed.data.REDROP_DRY_RUN === "true",
  NOTIFY_TIMEZONE: parsed.data.NOTIFY_TIMEZONE,
};

export function isOwner(chatId: string): boolean {
  if (!env.OWNER_TELEGRAM_CHAT_ID) return true;
  return chatId === env.OWNER_TELEGRAM_CHAT_ID;
}