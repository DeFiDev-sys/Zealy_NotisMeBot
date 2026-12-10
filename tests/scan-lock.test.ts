import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

/* Mock env before anything else */
vi.mock("../src/config/env", () => ({
  env: {
    TELEGRAM_BOT_TOKEN: "test-token",
    OWNER_TELEGRAM_CHAT_ID: "123456789",
    DATABASE_URL: "file:./test.db",
    SCRAPER_HEADLESS: true,
    SCRAPER_TIMEOUT: 60000,
    SCRAPER_RETRIES: 3,
    DEFAULT_SCAN_INTERVAL: 5,
    MIN_EXPECTED_QUEST_RATIO: 0.25,
    LOG_LEVEL: "info",
    MAX_CONCURRENT_SCANS: 2,
    SCRAPER_BLOCK_RESOURCES: true,
    SCRAPER_MAX_SCROLL_MS: 15000,
    NOTIFY_REDROPS: true,
    REDROP_MIN_ABSENCE_MINUTES: 30,
    REDROP_DRY_RUN: false,
    NOTIFY_TIMEZONE: "UTC",
  },
  isOwner: vi.fn(),
}));

vi.mock("../src/database/prisma", () => ({
  prisma: {
    scan: {
      upsert: vi.fn(),
      update: vi.fn(),
    },
    telegramOwner: {
      findFirst: vi.fn(),
    },
    quest: {
      findMany: vi.fn(),
    },
    project: {
      update: vi.fn(),
    },
  },
}));

vi.mock("../src/services/project-service", () => ({
  projectService: {
    findById: vi.fn(),
    updateLastChecked: vi.fn(),
    updateLastScanStarted: vi.fn(),
    setEffectiveInterval: vi.fn(),
    resetCleanScans: vi.fn(),
    incrementCleanScans: vi.fn(),
  },
}));

vi.mock("../src/services/quest-service", () => ({
  questService: {
    countByProjectId: vi.fn(),
    findByQuestId: vi.fn(),
    findByProjectId: vi.fn(),
    findMany: vi.fn(),
  },
}));

vi.mock("../src/scraper/zealy-scraper", () => ({
  createScraper: vi.fn(),
  ZealyQuestScraper: class {},
}));

import { prisma } from "../src/database/prisma";
import { projectService } from "../src/services/project-service";
import { questService } from "../src/services/quest-service";
import { createScraper } from "../src/scraper/zealy-scraper";
import { scanService } from "../src/services/scan-service";

describe("scanService lock handling", () => {
  const projectId = "test-project-id";

  beforeEach(() => {
    vi.clearAllMocks();

    /* Default mocks */
    (projectService.findById as any).mockResolvedValue({
      id: projectId,
      url: "https://zealy.io/cw/test/questboard/",
      projectSlug: "test",
      projectName: "Test Project",
      isActive: true,
    });

    (questService.countByProjectId as any).mockResolvedValue(0);
    (questService.findByQuestId as any).mockResolvedValue(null);
    (questService.findByProjectId as any).mockResolvedValue([]);
    (questService.findMany as any).mockResolvedValue([]);
    (prisma.quest.findMany as any).mockResolvedValue([]);
    (prisma.telegramOwner.findFirst as any).mockResolvedValue(null);
    (prisma.scan.upsert as any).mockResolvedValue({ id: "scan-1" });
    (prisma.scan.update as any).mockResolvedValue({});
    (prisma.project.update as any).mockResolvedValue({});
  });

  afterEach(() => {
    vi.resetAllMocks();
  });

  it("releases lock when prisma.scan.upsert throws", async () => {
    const upsertError = new Error("Database connection failed");
    (prisma.scan.upsert as any).mockRejectedValue(upsertError);

    /* Verify lock is initially free */
    expect(scanService.isScanning(projectId)).toBe(false);

    /* Call scanProject and expect it to throw */
    await expect(scanService.scanProject(projectId)).rejects.toThrow("Database connection failed");

    /* Lock should be released */
    expect(scanService.isScanning(projectId)).toBe(false);
  });

  it("releases lock when createScraper throws", async () => {
    const createError = new Error("Browser launch failed");
    (createScraper as any).mockRejectedValue(createError);

    expect(scanService.isScanning(projectId)).toBe(false);

    await expect(scanService.scanProject(projectId)).rejects.toThrow("Browser launch failed");

    expect(scanService.isScanning(projectId)).toBe(false);
  });

  it("releases lock when scraper.scanProject throws", async () => {
    const scanError = new Error("Navigation timeout");
    const mockScraper = {
      scanProject: vi.fn().mockRejectedValue(scanError),
      close: vi.fn().mockResolvedValue(undefined),
    };
    (createScraper as any).mockResolvedValue(mockScraper);

    expect(scanService.isScanning(projectId)).toBe(false);

    await expect(scanService.scanProject(projectId)).rejects.toThrow("Navigation timeout");

    expect(scanService.isScanning(projectId)).toBe(false);
  });

  it("releases lock on successful completion", async () => {
    const mockScraper = {
      scanProject: vi.fn().mockResolvedValue({
        quests: [],
        newQuests: [],
        questsFound: 0,
        newQuestsFound: 0,
        status: "completed",
      }),
      close: vi.fn().mockResolvedValue(undefined),
    };
    (createScraper as any).mockResolvedValue(mockScraper);

    expect(scanService.isScanning(projectId)).toBe(false);

    await scanService.scanProject(projectId);

    expect(scanService.isScanning(projectId)).toBe(false);
  });
});