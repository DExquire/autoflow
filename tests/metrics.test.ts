import { describe, expect, it } from 'vitest';
import { percentile, report } from '../src/report/metrics';
import type { RunRecord, StepRecord } from '../src/engine/types';

function step(over: Partial<StepRecord> = {}): StepRecord {
  return {
    stepId: 's', kind: 'http', status: 'ok', attempts: 1, durationMs: 1, logs: [], ...over,
  };
}

function run(over: Partial<RunRecord> = {}): RunRecord {
  return {
    runId: 'r', workflowId: 'wf', status: 'succeeded',
    startedAt: 0, durationMs: 100, steps: [step()], ...over,
  };
}

describe('percentile', () => {
  it('returns zero for no data rather than NaN', () => {
    expect(percentile([], 95)).toBe(0);
  });

  it('picks by nearest rank', () => {
    const values = [10, 20, 30, 40, 50, 60, 70, 80, 90, 100];
    expect(percentile(values, 50)).toBe(50);
    expect(percentile(values, 95)).toBe(100);
    expect(percentile(values, 10)).toBe(10);
  });

  it('does not care what order the input came in', () => {
    expect(percentile([90, 10, 50], 50)).toBe(50);
  });

  it('shows the slow tail that an average would hide', () => {
    // Ninety-nine fast runs and one timeout: the mean says 500ms, which is a
    // lie about what anyone experienced.
    const values = [...Array(99).fill(200), 30_000];
    const mean = values.reduce((a, b) => a + b, 0) / values.length;
    expect(Math.round(mean)).toBe(498);
    expect(percentile(values, 50)).toBe(200);
    expect(percentile(values, 100)).toBe(30_000);
  });
});

describe('report', () => {
  it('counts nothing for a workflow with no runs', () => {
    const r = report('missing', []);
    expect(r.runs).toBe(0);
    expect(r.successRate).toBe(0);
  });

  it('ignores runs belonging to another workflow', () => {
    const r = report('wf', [run(), run({ workflowId: 'other' })]);
    expect(r.runs).toBe(1);
  });

  it('counts successes, failures and duplicates', () => {
    const r = report('wf', [
      run(),
      run({ status: 'failed' }),
      run({ deduplicated: true }),
    ]);
    expect(r.succeeded).toBe(2);
    expect(r.failed).toBe(1);
    expect(r.deduplicated).toBe(1);
    expect(r.successRate).toBeCloseTo(2 / 3);
  });

  it('ranks the steps that fail most often first', () => {
    const r = report('wf', [
      run({ status: 'failed', steps: [step({ stepId: 'crm', status: 'failed', error: 'timeout' })] }),
      run({ status: 'failed', steps: [step({ stepId: 'crm', status: 'failed', error: 'timeout' })] }),
      run({ status: 'failed', steps: [step({ stepId: 'mail', status: 'failed', error: '550' })] }),
    ]);

    expect(r.failuresByStep.map((f) => f.stepId)).toEqual(['crm', 'mail']);
    expect(r.failuresByStep[0]!.failures).toBe(2);
    expect(r.failuresByStep[0]!.lastError).toBe('timeout');
  });

  it('surfaces steps that pass only after a retry', () => {
    const r = report('wf', [
      run({ steps: [step({ stepId: 'crm', attempts: 2 })] }),
      run({ steps: [step({ stepId: 'crm', attempts: 3 })] }),
      run({ steps: [step({ stepId: 'mail', attempts: 1 })] }),
    ]);

    expect(r.flakySteps).toEqual([{ stepId: 'crm', retriedRuns: 2 }]);
  });

  it('reports the duration percentiles', () => {
    const r = report('wf', [
      run({ durationMs: 100 }), run({ durationMs: 200 }),
      run({ durationMs: 300 }), run({ durationMs: 5_000 }),
    ]);
    expect(r.p50DurationMs).toBe(200);
    expect(r.p95DurationMs).toBe(5_000);
  });
});
