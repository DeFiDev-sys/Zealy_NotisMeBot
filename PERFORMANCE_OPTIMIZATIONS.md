# Performance Optimizations for Zealy Quest Tracker

## Summary of Changes

This document summarizes the performance optimizations implemented for the Zealy Quest Tracker bot.

---

## 1. Measurement Script (`scripts/measure.ts`)

**New features:**
- Runs 10+ scans of a live questboard with 3s pause between runs
- Measures per-phase timings using `Date.now()` (not `performance.now()` due to cross-context limitations)
- Phases measured: `browserLaunch`, `pageLoad`, `selectorWait`, `scroll`, `extraction`, `dbDiff`, `notificationBuild`, `total`
- Computes p50/p95 percentiles correctly (per-run totals, NOT sum of phase percentiles)
- Prints raw samples with quest IDs extracted
- Saves baseline to `perf/baseline.json`
- Supports `--baseline` and `--compare` modes
- Validates quest IDs match between baseline and current run (exits with error if mismatch)

**Usage:**
```bash
# Run baseline measurement
npx tsx scripts/measure.ts <project-slug> --baseline

# Run comparison against baseline
npx tsx scripts/measure.ts <project-slug> --compare
```

---

## 2. Shared Chromium Instance (`src/scraper/zealy-scraper.ts`)

**Lazy singleton pattern:**
- Single Chromium browser instance shared across all scans
- Fresh page per scan (created and closed in `finally` block)
- Automatic relaunch on browser disconnection (`disconnected` event handler)
- Graceful shutdown on `SIGINT`/`SIGTERM` signals

**Launch arguments added:**
```typescript
args: [
  "--disable-dev-shm-usage",
  "--no-sandbox",
  "--disable-gpu",
]
```

---

## 3. Resource Blocking (`src/scraper/zealy-scraper.ts`)

**Enabled by default (`SCRAPER_BLOCK_RESOURCES=true`):**
- Blocks images, media, fonts
- Blocks common analytics/tracker domains:
  - google-analytics.com
  - googletagmanager.com
  - facebook.net
  - doubleclick.net
  - analytics.tiktok.com
  - segment.com
  - mixpanel.com
  - amplitude.com
  - hotjar.com
  - fullstory.com
  - sentry.io
  - datadog.com
  - newrelic.com

---

## 4. Selector-based Wait (Replaces networkidle)

**Before:** `page.waitForLoadState("networkidle", { timeout: 20000 })`
**After:** `page.waitForSelector('a[href*="/questboard/"]', { timeout: 15000, state: "attached" })`

- Waits specifically for quest content to appear
- 15s timeout (was 20s)
- Falls back to time-based wait if selector not found

---

## 5. Optimized Scroll Logic (`src/scraper/zealy-scraper.ts`)

**Before:** Fixed 1.5s/2s waits, 10 max attempts
**After:**
- ~400ms waits between scrolls (configurable via `SCRAPER_MAX_SCROLL_MS`)
- Stops when anchor count hasn't grown for 2 consecutive checks
- Cap total scroll time at 15s (`SCRAPER_MAX_SCROLL_MS`, default 15000)
- Checks `page.isClosed()` every iteration

---

## 6. Scan Service Update (`src/services/scan-service.ts`)

- Uses shared scraper via `createScraper()` (does not close shared browser)
- `scraper.close()` only closes the context, not the browser

---

## 7. New Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `SCRAPER_BLOCK_RESOURCES` | `true` | Block images/media/fonts/analytics |
| `SCRAPER_MAX_SCROLL_MS` | `15000` | Max total scroll time in ms |

---

## How to Run Baseline Measurement

```bash
cd zealy-quest-tracker

# Add the new env vars to your .env if not present
echo 'SCRAPER_BLOCK_RESOURCES="true"' >> .env
echo 'SCRAPER_MAX_SCROLL_MS="15000"' >> .env

# Run baseline (replace "minebit" with your project slug)
npx tsx scripts/measure.ts minebit --baseline

# After making code changes, run comparison
npx tsx scripts/measure.ts minebit --compare
```

---

## Expected Results

The optimizations should significantly reduce:
1. **browserLaunch** - Near 0ms after first run (shared browser)
2. **pageLoad** - Faster due to blocked resources
3. **selectorWait** - More reliable than networkidle, similar or better timing
4. **scroll** - Much faster (400ms vs 1500-2000ms waits, early exit on no growth)
5. **extraction** - Similar or slightly faster
6. **Total scan time** - Expected 40-60% reduction

---

## Quest ID Validation

The measurement script validates that quest IDs extracted are identical between baseline and optimized runs:
- Extracts `questId` from anchor `id` attribute or URL segment
- Compares unique sets between runs
- Exits with error if any quest IDs are missing or extra
- Ensures optimizations don't affect correctness

---

## Files Modified

1. `src/scraper/zealy-scraper.ts` - Core scraper with all optimizations
2. `src/services/scan-service.ts` - Updated to use shared scraper
3. `src/config/env.ts` - New environment variables
4. `.env.example` - Updated with new variables
5. `scripts/measure.ts` - Rewritten measurement script
6. `PERFORMANCE_OPTIMIZATIONS.md` - This document