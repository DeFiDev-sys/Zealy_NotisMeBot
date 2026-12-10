-- Add lastCompletedScanAt to Project (if not exists)
ALTER TABLE "Project" ADD COLUMN IF NOT EXISTS "lastCompletedScanAt" TIMESTAMP(3);

-- Add lastDroppedAt and dropCount to Quest (if not exists)
ALTER TABLE "Quest" ADD COLUMN IF NOT EXISTS "lastDroppedAt" TIMESTAMP(3);
ALTER TABLE "Quest" ADD COLUMN IF NOT EXISTS "dropCount" INTEGER NOT NULL DEFAULT 0;

-- Create QuestDrop table if not exists
CREATE TABLE IF NOT EXISTS "QuestDrop" (
    "id" TEXT NOT NULL PRIMARY KEY DEFAULT gen_random_uuid(),
    "questId" TEXT NOT NULL,
    "projectId" TEXT NOT NULL,
    "droppedAt" TIMESTAMP(3) NOT NULL,
    "lastSeenBeforeAt" TIMESTAMP(3) NOT NULL,
    "previousDropAt" TIMESTAMP(3) NOT NULL,
    "absentMs" BIGINT NOT NULL,
    "gapMs" BIGINT NOT NULL,
    "notified" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT now()
);

-- Indexes (if not exists)
CREATE INDEX IF NOT EXISTS "QuestDrop_questId_droppedAt_idx" ON "QuestDrop"("questId", "droppedAt");
CREATE INDEX IF NOT EXISTS "QuestDrop_projectId_notified_idx" ON "QuestDrop"("projectId", "notified");