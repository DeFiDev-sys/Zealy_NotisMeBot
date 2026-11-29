/**
 * Global navigation gate: ensures at most one page.goto to zealy.io
 * starts every N ms across all scans in the process.
 */

let lastNavigationStart = 0;
const gateLock = Promise.resolve();

export function createNavigationGate(
  minIntervalMs: number = 800,
  maxJitterMs: number = 500
) {
  return {
    async waitForTurn(): Promise<void> {
      await gateLock;

      const now = Date.now();
      const timeSinceLastNav = now - lastNavigationStart;
      const requiredInterval = minIntervalMs + Math.random() * maxJitterMs;

      if (timeSinceLastNav < requiredInterval) {
        const waitTime = requiredInterval - timeSinceLastNav;
        await new Promise(resolve => setTimeout(resolve, waitTime));
      }

      lastNavigationStart = Date.now();
    },

    /** Reset the gate (for testing) */
    reset(): void {
      lastNavigationStart = 0;
    }
  };
}

/** Default gate instance for production use */
export const defaultNavigationGate = createNavigationGate();