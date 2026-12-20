import type { RunRecord } from '../engine/types';

/**
 * Keeps the last N runs.
 *
 * Bounded on purpose: an automation box that runs every minute will happily
 * fill memory with history nobody reads. In production this is a table; the
 * interface is the same, so swapping it is one file.
 */
export class RunStore {
  private readonly runs: RunRecord[] = [];

  constructor(private readonly capacity = 500) {}

  save(record: RunRecord): void {
    this.runs.push(record);
    if (this.runs.length > this.capacity) {
      this.runs.splice(0, this.runs.length - this.capacity);
    }
  }

  all(): readonly RunRecord[] {
    return this.runs;
  }

  byWorkflow(workflowId: string): RunRecord[] {
    return this.runs.filter((run) => run.workflowId === workflowId);
  }

  find(runId: string): RunRecord | undefined {
    return this.runs.find((run) => run.runId === runId);
  }

  get size(): number {
    return this.runs.length;
  }
}
