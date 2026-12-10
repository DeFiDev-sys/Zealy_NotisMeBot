import { QuestForRedrop } from "./scan-service";

/**
 * Detects quest drops based on absence time and previous scan.
 *
 * A quest is considered a drop if:
 * - prevCompletedScanAt - quest.lastSeenAt >= minAbsenceMs
 * - prevCompletedScanAt is not null (not first run after deploy)
 *
 * minAbsenceMs = max(REDROP_MIN_ABSENCE_MINUTES, 3 * project's effective scan interval) in milliseconds
 */
export async function detectRedrops({
  existingQuests,
  prevCompletedScanAt,
  now,
  minAbsenceMs,
}: {
  existingQuests: QuestForRedrop[];
  prevCompletedScanAt: Date | null;
  now: Date;
  minAbsenceMs: number;
}): Promise<QuestForRedrop[]> {
  // First run after deploy or brand-new project - no drops possible
  if (!prevCompletedScanAt) {
    return [];
  }

  const drops: QuestForRedrop[] = [];

  for (const quest of existingQuests) {
    // Calculate absence time BEFORE updating lastSeenAt in this scan
    // Absence = prevCompletedScanAt - quest.lastSeenAt
    // If quest was last seen before the previous scan completed, it was absent
    const absenceMs = prevCompletedScanAt.getTime() - quest.lastSeenAt.getTime();

    if (absenceMs >= minAbsenceMs) {
      drops.push(quest);
    }
  }

  return drops;
}