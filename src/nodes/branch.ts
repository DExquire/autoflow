import type { Step, StepContext } from '../engine/types';

export type BranchConfig = {
  id: string;
  /** Run the rest of the workflow only when this holds. */
  condition: (ctx: StepContext) => boolean;
  reason?: string;
};

/**
 * A gate: carries on when the condition holds, otherwise stops the run.
 *
 * Halting is neither skipping nor failing, and the difference matters. A lead
 * below the threshold must not reach the CRM step — skipping only the gate
 * itself would let it through, which is the bug this distinction exists to
 * prevent. Nor is it a failure: the run did exactly what it was asked to, so
 * it should not light up the dashboard red.
 */
export function branchStep(config: BranchConfig): Step {
  return {
    id: config.id,
    kind: 'branch',
    maxAttempts: 1,
    async run(ctx) {
      return config.condition(ctx)
        ? { status: 'ok', output: { passed: true } }
        : { status: 'halted', reason: config.reason ?? 'condition not met' };
    },
  };
}
