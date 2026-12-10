# Zealy Quest Tracker Bot

A personal Telegram bot that monitors Zealy questboards and sends notifications when new quests are detected.

## Features

- 🤖 Telegram bot with Telegraf
- 🔍 Monitors Zealy questboards for new quests
- 📊 Tracks multiple projects
- 🔔 Sends grouped Telegram notifications with inline buttons
- 🗄️ SQLite database with Prisma ORM
- ⏰ Automatic periodic scans (configurable interval)
- 📝 Manual scan commands
- ⏸️ Pause/resume projects
- 🗑️ Remove projects with confirmation

## Tech Stack

- **Runtime**: Node.js 20+
- **Language**: TypeScript (strict)
- **Package Manager**: pnpm
- **Telegram**: Telegraf
- **Web Scraping**: Playwright (Chromium)
- **Database**: SQLite with Prisma
- **Validation**: Zod
- **Testing**: Vitest
- **Logging**: Pino

## Project Structure

```
zealy-quest-tracker/
├── src/
│   ├── bot/
│   │   ├── bot.ts           # Bot initialization
│   │   └── commands.ts      # Command handlers
│   ├── scraper/
│   │   ├── zealy-scraper.ts     # Playwright scraper
│   │   ├── quest-extractor.ts   # Quest data extraction
│   │   └── selectors.ts         # CSS selectors
│   ├── services/
│   │   ├── project-service.ts   # Project CRUD
│   │   ├── quest-service.ts     # Quest CRUD
│   │   ├── scan-service.ts      # Scan orchestration
│   │   ├── scheduler-service.ts # Automatic scheduling
│   │   └── notification-service.ts # Telegram notifications
│   ├── database/
│   │   └── prisma.ts            # Prisma client
│   ├── config/
│   │   └── env.ts               # Environment validation
│   ├── utils/
│   │   ├── logger.ts            # Pino logger
│   │   └── zealy-url.ts         # URL parsing
│   ├── types/
│   │   └── index.ts             # Type definitions
│   └── index.ts                 # Entry point
├── prisma/
│   └── schema.prisma            # Database schema
├── tests/
│   ├── zealy-url.test.ts
│   └── quest-extractor.test.ts
├── .env.example
├── .gitignore
├── package.json
├── tsconfig.json
├── vitest.config.ts
└── README.md
```

## Installation

1. Clone the repository:
```bash
cd zealy-quest-tracker
```

2. Install dependencies:
```bash
pnpm install
```

3. Install Playwright browsers:
```bash
pnpm exec playwright install chromium
```

4. Copy environment file and configure:
```bash
cp .env.example .env
# Edit .env with your values
```

5. Generate Prisma client and create database:
```bash
pnpm db:generate
pnpm db:push
```

## Environment Variables

| Variable | Required | Description |
|----------|----------|-------------|
| `TELEGRAM_BOT_TOKEN` | Yes | Bot token from BotFather |
| `OWNER_TELEGRAM_CHAT_ID` | No | Restrict admin commands to this chat ID |
| `DATABASE_URL` | No | SQLite database path (default: `file:./dev.db`) |
| `SCRAPER_HEADLESS` | No | Run browser headless (default: `true`) |
| `SCRAPER_TIMEOUT` | No | Page load timeout in ms (default: `30000`) |
| `SCRAPER_RETRIES` | No | Number of retry attempts (default: `3`) |
| `DEFAULT_SCAN_INTERVAL_SECONDS` | No | Scan interval in seconds (default: `300`) |
| `MIN_EXPECTED_QUEST_RATIO` | No | Suspicious scan threshold (default: `0.25`) |
| `LOG_LEVEL` | No | Log level (default: `info`) |
| `NOTIFY_REDROPS` | No | Enable redrop notifications (default: `true`) |
| `REDROP_MIN_ABSENCE_MINUTES` | No | Minimum absence for redrop detection (default: `30`) |
| `REDROP_DRY_RUN` | No | Log redrops without notifying/recording (default: `false`) |
| `NOTIFY_TIMEZONE` | No | Timezone for formatting times (default: `UTC`) |

## Telegram BotFather Setup

1. Open Telegram and search for `@BotFather`
2. Send `/newbot` and follow instructions
3. Copy the bot token to `TELEGRAM_BOT_TOKEN` in `.env`
4. (Optional) Set a username, description, and profile picture

## Getting Your Telegram Chat ID

1. Start a chat with your bot
2. Send any message
3. Visit: `https://api.telegram.org/bot<YOUR_BOT_TOKEN>/getUpdates`
4. Find your `chat.id` in the response
5. Add it to `OWNER_TELEGRAM_CHAT_ID` in `.env`

## Running the Bot

Development mode (with auto-reload):
```bash
pnpm dev
```

Production mode:
```bash
pnpm build
pnpm start
```

You should see:
```
[INFO] Starting Zealy Quest Tracker...
[INFO] Database connected
[INFO] Bot started successfully
[INFO] Starting scheduler with 5 minute interval
```

## Adding a Zealy Project

1. Go to the Zealy questboard page (e.g., `https://zealy.io/cw/minebit/questboard/`)
2. Copy the URL
3. In Telegram, send:
```
/addproject https://zealy.io/cw/minebit/questboard/
```

The bot will:
- Validate the URL format
- Extract the project slug (`minebit`)
- Create a project with name "Minebit"
- Perform initial scan (no notifications by default)
- Start monitoring every 5 minutes

## Commands

| Command | Description | Example |
|---------|-------------|---------|
| `/start` | Register your chat ID and welcome message | `/start` |
| `/help` | Show available commands | `/help` |
| `/status` | Show bot status and statistics | `/status` |
| `/projects` | List all tracked projects | `/projects` |
| `/addproject <URL>` | Add a new Zealy questboard | `/addproject https://zealy.io/cw/minebit/questboard/` |
| `/scan` | Scan all active projects now | `/scan` |
| `/scan <slug>` | Scan specific project | `/scan minebit` |
| `/scanall` | Force scan ALL projects (bypasses interval) | `/scanall` |
| `/pause <slug>` | Stop auto-scanning a project | `/pause minebit` |
| `/resume <slug>` | Resume auto-scanning | `/resume minebit` |
| `/remove <slug>` | Delete project (with confirmation) | `/remove minebit` |
| `/interval <slug> <seconds>` | Set scan interval (30-3600s) | `/interval minebit 600` |
| `/scheduler` | Show scheduler status & next scans | `/scheduler` |
| `/drops <slug>` | List last 10 drops for project | `/drops minebit` |

## How Duplicate Detection Works

1. Each quest has a unique `questId` (from the anchor's `id` attribute or URL segment)
2. On each scan, quests are compared against the database by `questId`
3. If `questId` exists: update `lastSeenAt`, don't notify
4. If `questId` is new: save to database, add to `newQuests[]` array
5. After scan completes: if `newQuests.length > 0`, send grouped notification
6. Initial scan: saves quests without sending notifications (configurable)

## Redrop Detection (Quest Re-Appearance)

When a quest leaves the board and later re-appears, this is called a "drop" (re-drop). The bot can detect and notify about these.

### How Detection Works

1. **Batched processing**: All quests in a scan are fetched in a single query, classified in memory as new vs existing
2. **Absence measured against previous COMPLETED scan**: A quest is a drop if `prevCompletedScanAt - quest.lastSeenAt >= minAbsenceMs`
   - `lastSeenAt` is the value **before** this scan updates it
   - Uses `prevCompletedScanAt` (not real time), so bot downtime, failed scans, or partial page loads never create false drops
   - First run after deploy (no `prevCompletedScanAt`) returns no drops
3. **Minimum absence threshold**: `minAbsenceMs = max(REDROP_MIN_ABSENCE_MINUTES, 3 × project's effective scan interval)`
   - Default: max(30 min, 3 × 5 min) = 30 min
   - Prevents brief misses from triggering notifications
4. **Only on COMPLETED scans**: Failed/suspicious/blocked scans never update `lastCompletedScanAt`

### What Gets Recorded

When a drop is detected, a `QuestDrop` record is created with:
- `droppedAt`: When the drop was detected (scan time)
- `lastSeenBeforeAt`: The quest's `lastSeenAt` before this scan
- `previousDropAt`: Previous `lastDroppedAt` or `firstDetectedAt` (for first drop)
- `absentMs`: How long the quest was off the board (prevCompletedScanAt - lastSeenAt)
- `gapMs`: Time since previous drop (droppedAt - previousDropAt)
- `dropCount`: Incremented on Quest

### Notifications

- Redrop notifications are sent **after** the scan completes
- Delivered to **all chats** in `TelegramOwner` table (uses `broadcastDrops`)
- Includes: quest name, reward, "Open Quest" button, drop time (configured timezone + UTC), previous drop time, gap since last drop, off-board duration, total drop count
- If quest has ≥2 recorded gaps: shows **cadence** from median of last 5 gaps
  - daily (18-30h), weekly (5.5-8.5d), monthly (26-35d), otherwise "about every Xh/Xd"
  - "next expected around" = `droppedAt + median gap`
- `QuestDrop.notified` = true only after **at least one chat** receives it (retries next cycle on failure)
- Respects `NOTIFY_REDROPS=false` (still records, doesn't send)
- Creates one `NotificationLog` row per broadcast

### Board-wide Event Guard

If >10 quests drop in one scan:
- Still records all drops
- Sends **one summary message** (count + first 10 with links) instead of individual entries

### Dry Run Mode

Set `REDROP_DRY_RUN=true` to:
- Log detected drops: `{ projectSlug, questId, absentMs, gapMs }`
- Write nothing to database
- Send no notifications

### Important Notes

- **Detection times are accurate to the scan interval** — a quest that drops 2 minutes after a scan won't be detected until the next scan
- **Quests with cooldowns that stay listed are NOT detected** — only quests that fully leave and re-appear
- The `Quest` model now has `lastDroppedAt` and `dropCount` fields for tracking

## Known Limitations

- **No CAPTCHA/anti-bot bypass**: If Zealy presents CAPTCHAs, scans will fail
- **Single owner only**: No multi-user support
- **SQLite only**: Not suitable for high-concurrency production use
- **No web dashboard**: CLI/Telegram only
- **Playwright dependency**: Requires Chromium installation
- **Selector fragility**: Relies on Zealy's HTML structure (may break on site updates)
- **No quest categories**: All quests treated equally
- **No retry queue**: Failed notifications not retried automatically

## Database Schema

```prisma
model Project {
  id                   String   @id @default(cuid())
  url                  String   @unique
  projectSlug          String   @unique
  projectName          String
  isActive             Boolean  @default(true)
  createdAt            DateTime @default(now())
  updatedAt            DateTime @updatedAt
}

model Quest {
  id                   String   @id @default(cuid())
  questId              String   @unique
  project             Project   @relation(fields: [projectId], references: [id])
  projectId            String
  url                  String
  title                String
  description          String
  reward               String
  difficulty           String
  status               String   @default(pending)
  lastSeenAt           DateTime @default(now())
  createdAt            DateTime @default(now())
  updatedAt            DateTime @updatedAt
}
```

## Project Status Indicators

```
📊 TRACKED PROJECTS

🟢 Minebit
Status: Monitoring
Quests: 15
Last Scan: 2 minutes ago

🔴 AnotherProject
Status: Paused
Quests: 8
Last Scan: 1 hour ago
```

- 🟢 = Active (auto-scanning)
- 🔴 = Paused (manual scan only)

## Troubleshooting

| Issue | Solution |
|-------|----------|
| "Bot not responding" | Check `TELEGRAM_BOT_TOKEN` is correct, bot is running |
| "⛔ Unauthorized" | You're not the `OWNER_TELEGRAM_CHAT_ID` |
| "Invalid Zealy URL" | Must be `https://zealy.io/cw/{slug}/questboard/` |
| "Scan failed" | Check logs - usually network timeout or Zealy blocked bot |
| "No quests found" | Zealy may have changed HTML; check selectors |
| Chromium not found | Run `pnpm exec playwright install chromium` |
| Bot not starting | Check `.env` file for required variables |
| Database connection issues | Verify `DATABASE_URL` is correct and Prisma client is generated |
| High CPU usage | Reduce scan frequency or enable headless mode |
| Memory leaks | Restart the bot or use PM2 for process management |

## Customization

### Change Scan Interval
Per-project: not yet implemented (uses `DEFAULT_SCAN_INTERVAL`)
Global: edit `DEFAULT_SCAN_INTERVAL` in `.env` (minutes)

### Enable Initial Scan Notifications
By default, first scan saves quests silently. To notify on initial scan:
```env
# Not yet implemented per-project, but you can modify project-service.ts
notifyOnInitialScan=true
```

### Adjust Suspicious Scan Threshold
If Zealy often returns fewer quests temporarily:
```env
MIN_EXPECTED_QUEST_RATIO=0.1  # Allow 90% drop before flagging
```

## Running in Production (Linux)

```bash
# Use PM2 for process management
pnpm install -g pm2
pnpm build
pm2 start dist/index.js --name zealy-tracker
pm2 save
pm2 startup
```

Or systemd service:
```ini
# /etc/systemd/system/zealy-tracker.service
[Unit]
Description=Zealy Quest Tracker
After=network.target

[Service]
Type=simple
User=youruser
WorkingDirectory=/path/to/zealy-quest-tracker
ExecStart=/usr/bin/node dist/index.js
Restart=on-failure
Environment=NODE_ENV=production

[Install]
WantedBy=multi-user.target
```

## Database Management

```bash
# Open Prisma Studio (web UI)
pnpm db:studio

# Reset database (careful - deletes all data)
pnpm exec prisma migrate reset

# View schema
cat prisma/schema.prisma
```

## Security Notes

- **Never commit `.env`** - contains bot token
- **Set `OWNER_TELEGRAM_CHAT_ID`** - prevents unauthorized access
- **Bot token = full control** - treat like a password
- **Runs locally** - no external servers see your data

## Support

Check logs for errors:
```bash
pnpm dev  # Shows structured logs
```

Common log prefixes:
- `[bot]` - Telegram events
- `[zealy-scraper]` - Scraping activity
- `[scan-service]` - Scan orchestration
- `[notification-service]` - Message sending
- `[scheduler-service]` - Scheduled runs