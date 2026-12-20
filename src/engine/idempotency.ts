import type { RunRecord } from './types';

/**
 * Stops the same delivery being processed twice.
 *
 * Every webhook provider retries. Stripe retries, Meta retries, a CRM retries,
 * and a network blip between their server and yours produces a duplicate even
 * when nothing is wrong. Without a guard that duplicate becomes a second
 * invoice, a second message to the customer, a second row in the ledger.
 *
 * Reservations are held so that two deliveries arriving at the same moment
 * cannot both get past the check: the first one in wins and the second waits
 * for its result rather than running its own copy.
 */
export class IdempotencyStore {
  private readonly completed = new Map<string, { record: RunRecord; at: number }>();
  private readonly inFlight = new Map<string, Promise<RunRecord>>();

  constructor(
    private readonly ttlMs = 24 * 60 * 60 * 1000,
    private readonly now: () => number = Date.now,
  ) {}

  /**
   * Run `work` for this key, or return what the first caller got.
   *
   * A failed run is not remembered: whatever went wrong may have been
   * transient, and the provider's next retry should be allowed to try again.
   */
  async once(key: string, work: () => Promise<RunRecord>): Promise<RunRecord> {
    this.evictExpired();

    const done = this.completed.get(key);
    if (done) return { ...done.record, deduplicated: true };

    const running = this.inFlight.get(key);
    if (running) return { ...(await running), deduplicated: true };

    const promise = work();
    this.inFlight.set(key, promise);

    try {
      const record = await promise;
      if (record.status === 'succeeded') {
        this.completed.set(key, { record, at: this.now() });
      }
      return record;
    } finally {
      this.inFlight.delete(key);
    }
  }

  has(key: string): boolean {
    this.evictExpired();
    return this.completed.has(key);
  }

  get size(): number {
    this.evictExpired();
    return this.completed.size;
  }

  private evictExpired(): void {
    const cutoff = this.now() - this.ttlMs;
    for (const [key, entry] of this.completed) {
      if (entry.at < cutoff) this.completed.delete(key);
    }
  }
}
