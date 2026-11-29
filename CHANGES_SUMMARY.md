# Scheduler Rewrite - Changes Summary

## Files Changed

### 1. Database Schema (`prisma/schema.prisma`)
- Added `scanIntervalSeconds` (Int, default 300) - replaces `scanIntervalMinutes`
- Added `lastScanStartedAt` (DateTime?) - for start-to-start scheduling
- Added `effectiveIntervalSec` (Int?) - for dynamic interval adjustment
- Added `consecutiveCleanScans` (Int, default 0) - tracks clean scans for interval recovery

### 2. Migration (`prisma/migrations/20241129000000_add_scan_interval_seconds/migration.sql`)
```sql
ALTER TABLE "Project" ADD COLUMN "scanIntervalSeconds" INTEGER NOT NULL DEFAULT 300;
UPDATE "Project" SET "scanIntervalSeconds" = "scanIntervalMinutes" * 60;
ALTER TABLE "Project" ADD COLUMN "lastScanStartedAt" TIMESTAMP(3);
ALTER TABLE "Project" ADD COLUMN "effectiveIntervalSec" INTEGER;
ALTER TABLE "Project" ADD COLUMN "consecutiveCleanScans" INTEGER NOT NULL DEFAULT 0;
```

### 3. Environment Variables (`.env.example` + `src/config/env.ts`)
**New variables:**
- `DEFAULT_SCAN_INTERVAL_SECONDS=300` (replaces `DEFAULT_SCAN_INTERVAL`)
- `SCHEDULER_TICK_MS=5000` - scheduler tick interval
- `NAVIGATION_GATE_MS=800` - min interval between zealy.io navigations
- `NAVIGATION_JITTER_MS=500` - random jitter for navigation gate
- `MAX_CONCURRENT_SCANS=3` (clamped to max 3)

### 4. New Utility Files
- `src/utils/semaphore.ts` - Promise-queue semaphore (no setImmediate polling)
- `src/utils/navigation-gate.ts` - Global navigation gate (1 page.goto per 800ms + jitter)

### 5. Core Service Changes
- **`src/services/project-service.ts`** - Updated for seconds-based intervals, new fields
- **`src/services/scan-service.ts`** - 
  - Added deadline/AbortSignal support (120s timeout)
  - Politeness logic: doubles interval on suspicious/failed/non-200, alerts once
  - Halves interval back after 3 consecutive clean scans
  - Records `lastScanStartedAt` for start-to-start scheduling
- **`src/services/scheduler-service.ts`** - Complete rewrite:
  - Tick every 5s (configurable)
  - No `isRunning` barrier - scans fire immediately when due
  - Start-to-start scheduling with ±10% jitter
  - Uses semaphore for concurrency (max 3)
  - Navigation gate for politeness (800ms + 0-500ms jitter)
  - No stagger delays
- **`src/scraper/zealy-scraper.ts`** - Uses navigation gate before `page.goto`
- **`src/bot/commands.ts`** - 
  - Added `/interval <slug> <seconds>` (min 30, max 3600)
  - Updated `/projects` and `/scheduler` to show seconds + effective interval

### 6. Types (`src/types/index.ts`)
- Updated `ProjectWithStats` with new fields

## Post-Migration Steps Required

```bash
# 1. Generate Prisma client (required for TypeScript to compile)
npx prisma generate

# 2. Run migration
npx prisma migrate deploy
```

## Measurement Plan (Item 8)

To compare old vs new scheduler, run:

```bash
# Find 3 projects with most quests
npx tsx scripts/measure.ts --compare-projects 3

# Or manually:
# 1. Run old scheduler for 3 cycles, measure:
#    - Total wall-clock to scan all 3
#    - Per-scan p50/p95
#    - Peak RSS
#    - Detection latency (cycle-to-cycle per project)
# 2. Deploy new code
# 3. Run new scheduler for 3 cycles, measure same metrics
# 4. Assert quest IDs identical
```

The measurement script `scripts/measure.ts` already supports `--compare` mode with quest ID validation.