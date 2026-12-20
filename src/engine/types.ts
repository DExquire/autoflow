/** A bag of JSON-ish data flowing between steps. */
export type Json = string | number | boolean | null | Json[] | { [key: string]: Json };
export type Payload = Record<string, Json>;

export type StepKind = 'http' | 'transform' | 'branch' | 'agent' | 'delay';

export type StepResult =
  | { status: 'ok'; output: Payload }
  /** This step did not apply; carry on with the next one. */
  | { status: 'skipped'; reason: string }
  /** Stop the run here, successfully. Used by gates. */
  | { status: 'halted'; reason: string }
  | { status: 'failed'; error: string; retryable: boolean };

export type StepContext = {
  /** Everything produced so far, keyed by step id. */
  readonly outputs: Readonly<Record<string, Payload>>;
  readonly input: Payload;
  readonly runId: string;
  readonly attempt: number;
  log(message: string): void;
};

export type Step = {
  id: string;
  kind: StepKind;
  /** How many times to try this step in total. 1 means no retry. */
  maxAttempts?: number;
  /** When present and false-y at run time, the step is skipped. */
  when?: (ctx: StepContext) => boolean;
  run(ctx: StepContext): Promise<StepResult>;
};

export type Workflow = {
  id: string;
  name: string;
  steps: Step[];
};

export type StepRecord = {
  stepId: string;
  kind: StepKind;
  status: 'ok' | 'skipped' | 'halted' | 'failed';
  attempts: number;
  durationMs: number;
  error?: string;
  logs: string[];
};

export type RunRecord = {
  runId: string;
  workflowId: string;
  status: 'succeeded' | 'failed';
  /** Set when a gate ended the run early. The run still counts as a success. */
  haltedAt?: string;
  startedAt: number;
  durationMs: number;
  steps: StepRecord[];
  /** Set when this run reused the result of an earlier identical delivery. */
  deduplicated?: boolean;
};
