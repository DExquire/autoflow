import { describe, expect, it, vi } from 'vitest';
import { IdempotencyStore } from '../src/engine/idempotency';
import type { RunRecord } from '../src/engine/types';

function record(status: 'succeeded' | 'failed' = 'succeeded'): RunRecord {
  return {
    runId: `run_${Math.random().toString(36).slice(2)}`,
    workflowId: 'wf',
    status,
    startedAt: 0,
    durationMs: 1,
    steps: [],
  };
}

describe('IdempotencyStore', () => {
  it('runs the work the first time', async () => {
    const store = new IdempotencyStore();
    const work = vi.fn().mockResolvedValue(record());

    const result = await store.once('delivery-1', work);
    expect(work).toHaveBeenCalledTimes(1);
    expect(result.deduplicated).toBeUndefined();
  });

  it('does not run it again for the same delivery', async () => {
    const store = new IdempotencyStore();
    const work = vi.fn().mockResolvedValue(record());

    const first = await store.once('delivery-1', work);
    const second = await store.once('delivery-1', work);

    expect(work).toHaveBeenCalledTimes(1);
    expect(second.runId).toBe(first.runId);
    expect(second.deduplicated).toBe(true);
  });

  it('treats a different delivery as different work', async () => {
    const store = new IdempotencyStore();
    const work = vi.fn().mockImplementation(async () => record());

    await store.once('a', work);
    await store.once('b', work);
    expect(work).toHaveBeenCalledTimes(2);
  });

  it('collapses two deliveries that arrive at the same moment', async () => {
    const store = new IdempotencyStore();
    let resolve: (value: RunRecord) => void = () => {};
    const pending = new Promise<RunRecord>((r) => { resolve = r; });
    const work = vi.fn().mockReturnValue(pending);

    const both = Promise.all([store.once('same', work), store.once('same', work)]);
    resolve(record());
    const [first, second] = await both;

    expect(work).toHaveBeenCalledTimes(1);
    expect(second.runId).toBe(first.runId);
  });

  it('lets a failed run be retried, because the cause may have been transient', async () => {
    const store = new IdempotencyStore();
    const work = vi
      .fn()
      .mockResolvedValueOnce(record('failed'))
      .mockResolvedValueOnce(record('succeeded'));

    const first = await store.once('k', work);
    expect(first.status).toBe('failed');

    const second = await store.once('k', work);
    expect(work).toHaveBeenCalledTimes(2);
    expect(second.status).toBe('succeeded');
  });

  it('forgets a key once its TTL has passed', async () => {
    let clock = 0;
    const store = new IdempotencyStore(1_000, () => clock);
    const work = vi.fn().mockImplementation(async () => record());

    await store.once('k', work);
    expect(store.has('k')).toBe(true);

    clock = 2_000;
    expect(store.has('k')).toBe(false);
    await store.once('k', work);
    expect(work).toHaveBeenCalledTimes(2);
  });

  it('releases the in-flight slot when the work throws', async () => {
    const store = new IdempotencyStore();
    const failing = vi.fn().mockRejectedValue(new Error('crash'));

    await expect(store.once('k', failing)).rejects.toThrow('crash');

    const succeeding = vi.fn().mockResolvedValue(record());
    await store.once('k', succeeding);
    expect(succeeding).toHaveBeenCalledTimes(1);
  });
});
