import type {
  Payload,
  RunRecord,
  Step,
  StepContext,
  StepRecord,
  Workflow,
} from './types';

export type EngineOptions = {
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Base delay for the exponential backoff between attempts. */
  backoffBaseMs?: number;
  newRunId?: () => string;
};

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

let counter = 0;
const defaultRunId = () => `run_${Date.now().toString(36)}_${(counter++).toString(36)}`;

/**
 * Runs a workflow one step at a time.
 *
 * Steps are sequential on purpose. These workflows move money, create records
 * in somebody's CRM and send messages to real customers, and the order in
 * which that happens is part of the contract. Parallelism here would buy
 * milliseconds and cost predictability.
 *
 * A failing step stops the run. Continuing past a failure means later steps
 * work from data that was never produced, and the damage is harder to unpick
 * than the original error.
 */
export class Engine {
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly backoffBaseMs: number;
  private readonly newRunId: () => string;

  constructor(options: EngineOptions = {}) {
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? defaultSleep;
    this.backoffBaseMs = options.backoffBaseMs ?? 250;
    this.newRunId = options.newRunId ?? defaultRunId;
  }

  async run(workflow: Workflow, input: Payload = {}): Promise<RunRecord> {
    const runId = this.newRunId();
    const startedAt = this.now();
    const outputs: Record<string, Payload> = {};
    const steps: StepRecord[] = [];

    for (const step of workflow.steps) {
      const record = await this.runStep(step, { outputs, input, runId });
      steps.push(record);

      if (record.status === 'ok') {
        outputs[step.id] = record.output;
      }
      if (record.status === 'halted') {
        // A gate decided the rest of the workflow does not apply. That is a
        // decision, not a fault: the run succeeded in doing nothing.
        return {
          runId,
          workflowId: workflow.id,
          status: 'succeeded',
          startedAt,
          durationMs: this.now() - startedAt,
          steps,
          haltedAt: step.id,
        };
      }
      if (record.status === 'failed') {
        return {
          runId,
          workflowId: workflow.id,
          status: 'failed',
          startedAt,
          durationMs: this.now() - startedAt,
          steps,
        };
      }
    }

    return {
      runId,
      workflowId: workflow.id,
      status: 'succeeded',
      startedAt,
      durationMs: this.now() - startedAt,
      steps,
    };
  }

  private async runStep(
    step: Step,
    env: { outputs: Record<string, Payload>; input: Payload; runId: string },
  ): Promise<StepRecord & { output: Payload }> {
    const logs: string[] = [];
    const startedAt = this.now();
    const maxAttempts = Math.max(1, step.maxAttempts ?? 1);

    const makeContext = (attempt: number): StepContext => ({
      outputs: env.outputs,
      input: env.input,
      runId: env.runId,
      attempt,
      log: (message) => logs.push(message),
    });

    if (step.when && !step.when(makeContext(1))) {
      return {
        stepId: step.id,
        kind: step.kind,
        status: 'skipped',
        attempts: 0,
        durationMs: this.now() - startedAt,
        logs,
        output: {},
      };
    }

    let lastError = 'unknown error';
    // The number of attempts actually made, which is not the same as the
    // limit: a permanent failure stops after one, and the report has to say
    // so or the retry metrics are fiction.
    let attemptsMade = 0;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      attemptsMade = attempt;
      let result;
      try {
        result = await step.run(makeContext(attempt));
      } catch (error) {
        // A step that throws is treated as a retryable failure: the usual
        // cause is a socket dying mid-request, which is exactly what retries
        // are for.
        result = {
          status: 'failed' as const,
          error: error instanceof Error ? error.message : String(error),
          retryable: true,
        };
      }

      if (result.status === 'ok') {
        return {
          stepId: step.id,
          kind: step.kind,
          status: 'ok',
          attempts: attempt,
          durationMs: this.now() - startedAt,
          logs,
          output: result.output,
        };
      }

      if (result.status === 'skipped' || result.status === 'halted') {
        logs.push(`${result.status}: ${result.reason}`);
        return {
          stepId: step.id,
          kind: step.kind,
          status: result.status,
          attempts: attempt,
          durationMs: this.now() - startedAt,
          logs,
          output: {},
        };
      }

      lastError = result.error;
      logs.push(`attempt ${attempt} failed: ${result.error}`);

      if (!result.retryable || attempt === maxAttempts) break;
      await this.sleep(this.backoffBaseMs * 2 ** (attempt - 1));
    }

    return {
      stepId: step.id,
      kind: step.kind,
      status: 'failed',
      attempts: attemptsMade,
      durationMs: this.now() - startedAt,
      error: lastError,
      logs,
      output: {},
    };
  }
}
