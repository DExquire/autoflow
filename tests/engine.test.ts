import { describe, expect, it, vi } from 'vitest';
import { Engine } from '../src/engine/engine';
import type { Step, Workflow } from '../src/engine/types';

const noSleep = () => Promise.resolve();

function okStep(id: string, output: Record<string, string> = {}): Step {
  return { id, kind: 'transform', run: async () => ({ status: 'ok', output }) };
}

function failStep(id: string, retryable = true): Step {
  return {
    id,
    kind: 'http',
    maxAttempts: 3,
    run: async () => ({ status: 'failed', error: 'boom', retryable }),
  };
}

function wf(steps: Step[]): Workflow {
  return { id: 'wf', name: 'test', steps };
}

describe('Engine', () => {
  it('runs every step and reports success', async () => {
    const engine = new Engine({ sleep: noSleep });
    const record = await engine.run(wf([okStep('a'), okStep('b')]));

    expect(record.status).toBe('succeeded');
    expect(record.steps.map((s) => s.stepId)).toEqual(['a', 'b']);
  });

  it('passes earlier output to later steps', async () => {
    const engine = new Engine({ sleep: noSleep });
    const seen: unknown[] = [];

    const workflow = wf([
      okStep('first', { value: 'hello' }),
      {
        id: 'second',
        kind: 'transform',
        async run(ctx) {
          seen.push(ctx.outputs.first);
          return { status: 'ok', output: {} };
        },
      },
    ]);

    await engine.run(workflow);
    expect(seen[0]).toEqual({ value: 'hello' });
  });

  it('makes the original input available to every step', async () => {
    const engine = new Engine({ sleep: noSleep });
    let captured: unknown;
    await engine.run(
      wf([
        {
          id: 'a',
          kind: 'transform',
          async run(ctx) {
            captured = ctx.input;
            return { status: 'ok', output: {} };
          },
        },
      ]),
      { email: 'a@b.test' },
    );
    expect(captured).toEqual({ email: 'a@b.test' });
  });

  it('stops at the first failure rather than running on broken data', async () => {
    const engine = new Engine({ sleep: noSleep });
    const after = vi.fn();

    const record = await engine.run(
      wf([
        okStep('a'),
        failStep('b'),
        { id: 'c', kind: 'transform', run: after as never },
      ]),
    );

    expect(record.status).toBe('failed');
    expect(record.steps).toHaveLength(2);
    expect(after).not.toHaveBeenCalled();
  });

  it('retries a retryable failure up to the limit', async () => {
    const engine = new Engine({ sleep: noSleep });
    const record = await engine.run(wf([failStep('b', true)]));
    expect(record.steps[0]!.attempts).toBe(3);
  });

  it('does not retry when the step says the failure is permanent', async () => {
    const engine = new Engine({ sleep: noSleep });
    const record = await engine.run(wf([failStep('b', false)]));
    expect(record.steps[0]!.attempts).toBe(1);
  });

  it('backs off for longer after each attempt', async () => {
    const waits: number[] = [];
    const engine = new Engine({
      sleep: async (ms) => { waits.push(ms); },
      backoffBaseMs: 100,
    });
    await engine.run(wf([failStep('b')]));
    expect(waits).toEqual([100, 200]);
  });

  it('succeeds on a later attempt and records how many it took', async () => {
    let calls = 0;
    const flaky: Step = {
      id: 'flaky',
      kind: 'http',
      maxAttempts: 3,
      async run() {
        calls += 1;
        return calls < 3
          ? { status: 'failed', error: 'socket hang up', retryable: true }
          : { status: 'ok', output: { ok: true } };
      },
    };

    const record = await new Engine({ sleep: noSleep }).run(wf([flaky]));
    expect(record.status).toBe('succeeded');
    expect(record.steps[0]!.attempts).toBe(3);
  });

  it('treats a thrown error as a retryable failure', async () => {
    const thrower: Step = {
      id: 'x',
      kind: 'http',
      maxAttempts: 2,
      async run() {
        throw new Error('ECONNRESET');
      },
    };
    const record = await new Engine({ sleep: noSleep }).run(wf([thrower]));
    expect(record.steps[0]!.attempts).toBe(2);
    expect(record.steps[0]!.error).toBe('ECONNRESET');
  });

  it('skips a step whose condition does not hold, without failing the run', async () => {
    const engine = new Engine({ sleep: noSleep });
    const record = await engine.run(
      wf([{ ...okStep('maybe'), when: () => false }, okStep('after')]),
    );

    expect(record.status).toBe('succeeded');
    expect(record.steps[0]!.status).toBe('skipped');
    expect(record.steps[1]!.status).toBe('ok');
  });

  it('does not expose the output of a skipped step', async () => {
    const engine = new Engine({ sleep: noSleep });
    let seen: unknown = 'untouched';

    await engine.run(
      wf([
        { ...okStep('skipped', { v: '1' }), when: () => false },
        {
          id: 'next',
          kind: 'transform',
          async run(ctx) {
            seen = ctx.outputs.skipped;
            return { status: 'ok', output: {} };
          },
        },
      ]),
    );
    expect(seen).toBeUndefined();
  });

  it('gives each run its own id', async () => {
    const engine = new Engine({ sleep: noSleep });
    const a = await engine.run(wf([okStep('a')]));
    const b = await engine.run(wf([okStep('a')]));
    expect(a.runId).not.toBe(b.runId);
  });

  it('collects the logs a step wrote', async () => {
    const engine = new Engine({ sleep: noSleep });
    const record = await engine.run(
      wf([
        {
          id: 'chatty',
          kind: 'transform',
          async run(ctx) {
            ctx.log('first');
            ctx.log('second');
            return { status: 'ok', output: {} };
          },
        },
      ]),
    );
    expect(record.steps[0]!.logs).toEqual(['first', 'second']);
  });
});
