-- Add scanIntervalSeconds column with default 300 (5 minutes)
ALTER TABLE "Project" ADD COLUMN "scanIntervalSeconds" INTEGER NOT NULL DEFAULT 300;

-- Backfill from scanIntervalMinutes * 60
UPDATE "Project" SET "scanIntervalSeconds" = "scanIntervalMinutes" * 60;

-- Add lastScanStartedAt column
ALTER TABLE "Project" ADD COLUMN "lastScanStartedAt" TIMESTAMP(3);

-- Add effectiveIntervalSec column (nullable, will be set when needed)
ALTER TABLE "Project" ADD COLUMN "effectiveIntervalSec" INTEGER;

-- Add consecutiveCleanScans column
ALTER TABLE "Project" ADD COLUMN "consecutiveCleanScans" INTEGER NOT NULL DEFAULT 0;