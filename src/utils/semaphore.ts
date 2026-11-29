/**
 * Promise-queue semaphore for limiting concurrency.
 * No setImmediate polling - uses proper promise resolution.
 */

export class Semaphore {
  private permits: number;
  private waitQueue: Array<() => void> = [];

  constructor(permits: number) {
    if (permits <= 0) throw new Error("Semaphore permits must be > 0");
    this.permits = permits;
  }

  /**
   * Acquire a permit, waiting if necessary.
   * Returns a release function that must be called when done.
   */
  async acquire(): Promise<() => void> {
    if (this.permits > 0) {
      this.permits--;
      return this.release.bind(this);
    }

    // Wait for a permit to become available
    await new Promise<void>((resolve) => {
      this.waitQueue.push(resolve);
    });
    this.permits--;
    return this.release.bind(this);
  }

  private release() {
    this.permits++;
    const next = this.waitQueue.shift();
    if (next) {
      next();
    }
  }

  /** Number of currently available permits */
  available(): number {
    return this.permits;
  }

  /** Number of waiters in queue */
  waiting(): number {
    return this.waitQueue.length;
  }
}

/**
 * Run a function with semaphore-based concurrency limiting.
 */
export async function withSemaphore<T>(semaphore: Semaphore, fn: () => Promise<T>): Promise<T> {
  const release = await semaphore.acquire();
  try {
    return await fn();
  } finally {
    release();
  }
}

/**
 * Creates a semaphore with clamped max concurrency (default 3, max 3).
 */
export function createScanSemaphore(maxConcurrent: number = 3): Semaphore {
  const clamped = Math.max(1, Math.min(3, maxConcurrent));
  return new Semaphore(clamped);
}