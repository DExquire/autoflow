import type { RunRecord } from '../engine/types';

export type StepFailure = { stepId: string; failures: number; lastError: string };

export type WorkflowReport = {
  workflowId: string;
  runs: number;
  succeeded: number;
  failed: number;
  deduplicated: number;
  successRate: number;
  p50DurationMs: number;
  p95DurationMs: number;
  /** Worst offenders first — where to look when something is wrong. */
  failuresByStep: StepFailure[];
  /** Steps that needed more than one attempt but got there in the end. */
  flakySteps: { stepId: string; retriedRuns: number }[];
};

/**
 * Percentile by nearest rank.
 *
 * The mean is the wrong summary for durations: one 30-second timeout among a
 * hundred 200ms runs barely moves the average, while the p95 shows it. The
 * slow tail is what customers notice and what wakes someone up.
 */
export function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil((p / 100) * sorted.length);
  const index = Math.min(sorted.length, Math.max(1, rank)) - 1;
  return sorted[index] as number;
}

export function report(workflowId: string, runs: readonly RunRecord[]): WorkflowReport {
  const mine = runs.filter((run) => run.workflowId === workflowId);
  const succeeded = mine.filter((r) => r.status === 'succeeded').length;
  const failed = mine.length - succeeded;
  const deduplicated = mine.filter((r) => r.deduplicated).length;
  const durations = mine.map((r) => r.durationMs);

  const failureMap = new Map<string, StepFailure>();
  const flakyMap = new Map<string, number>();

  for (const run of mine) {
    for (const step of run.steps) {
      if (step.status === 'failed') {
        const entry = failureMap.get(step.stepId) ?? {
          stepId: step.stepId,
          failures: 0,
          lastError: '',
        };
        entry.failures += 1;
        entry.lastError = step.error ?? entry.lastError;
        failureMap.set(step.stepId, entry);
      } else if (step.status === 'ok' && step.attempts > 1) {
        flakyMap.set(step.stepId, (flakyMap.get(step.stepId) ?? 0) + 1);
      }
    }
  }

  return {
    workflowId,
    runs: mine.length,
    succeeded,
    failed,
    deduplicated,
    successRate: mine.length === 0 ? 0 : succeeded / mine.length,
    p50DurationMs: percentile(durations, 50),
    p95DurationMs: percentile(durations, 95),
    failuresByStep: [...failureMap.values()].sort((a, b) => b.failures - a.failures),
    flakySteps: [...flakyMap.entries()]
      .map(([stepId, retriedRuns]) => ({ stepId, retriedRuns }))
      .sort((a, b) => b.retriedRuns - a.retriedRuns),
  };
}
