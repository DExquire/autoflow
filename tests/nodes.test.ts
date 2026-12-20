import { describe, expect, it, vi } from 'vitest';
import { Engine } from '../src/engine/engine';
import { agentStep, type Model, type Tool } from '../src/nodes/agent';
import { branchStep } from '../src/nodes/branch';
import { httpStep } from '../src/nodes/http';
import { transformStep } from '../src/nodes/transform';
import type { Payload, StepContext, Workflow } from '../src/engine/types';

const noSleep = () => Promise.resolve();
const ctx = (over: Partial<StepContext> = {}): StepContext => ({
  outputs: {}, input: {}, runId: 'r', attempt: 1, log: () => {}, ...over,
});

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

describe('httpStep', () => {
  it('returns the parsed body', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse({ id: 7 }));
    const step = httpStep({ id: 'h', url: 'https://x.test/a', fetchImpl });
    const result = await step.run(ctx());
    expect(result).toEqual({ status: 'ok', output: { status: 200, data: { id: 7 } } });
  });

  it('builds the url from earlier output', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse({}));
    const step = httpStep({
      id: 'h',
      url: (c) => `https://x.test/contacts/${(c.outputs.prev as Payload).id}`,
      fetchImpl,
    });
    await step.run(ctx({ outputs: { prev: { id: 55 } } }));
    expect(fetchImpl.mock.calls[0]![0]).toBe('https://x.test/contacts/55');
  });

  it('marks a 500 retryable and a 400 not', async () => {
    const server = httpStep({
      id: 'h', url: 'https://x.test', fetchImpl: vi.fn().mockResolvedValue(jsonResponse({}, 500)),
    });
    const client = httpStep({
      id: 'h', url: 'https://x.test', fetchImpl: vi.fn().mockResolvedValue(jsonResponse({}, 400)),
    });

    expect(await server.run(ctx())).toMatchObject({ status: 'failed', retryable: true });
    expect(await client.run(ctx())).toMatchObject({ status: 'failed', retryable: false });
  });

  it('marks 429 retryable, because the server is asking us to wait', async () => {
    const step = httpStep({
      id: 'h', url: 'https://x.test', fetchImpl: vi.fn().mockResolvedValue(jsonResponse({}, 429)),
    });
    expect(await step.run(ctx())).toMatchObject({ retryable: true });
  });

  it('sends a json body on POST', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse({}));
    const step = httpStep({
      id: 'h', method: 'POST', url: 'https://x.test', body: () => ({ a: 1 }), fetchImpl,
    });
    await step.run(ctx());
    const init = fetchImpl.mock.calls[0]![1] as RequestInit;
    expect(init.body).toBe('{"a":1}');
    expect((init.headers as Record<string, string>)['content-type']).toBe('application/json');
  });
});

describe('transformStep', () => {
  it('reshapes the payload', async () => {
    const step = transformStep({
      id: 't',
      map: (c) => ({ full_name: `${c.input.first} ${c.input.last}` }),
    });
    const result = await step.run(ctx({ input: { first: 'Denys', last: 'P' } }));
    expect(result).toEqual({ status: 'ok', output: { full_name: 'Denys P' } });
  });

  it('fails without retrying when the mapping throws', async () => {
    const step = transformStep({
      id: 't',
      map: () => { throw new Error('field missing'); },
    });
    expect(await step.run(ctx())).toEqual({
      status: 'failed', error: 'field missing', retryable: false,
    });
  });
});

describe('branchStep', () => {
  it('passes when the condition holds', async () => {
    const step = branchStep({ id: 'b', condition: () => true });
    expect(await step.run(ctx())).toEqual({ status: 'ok', output: { passed: true } });
  });

  it('halts with a reason when it does not', async () => {
    const step = branchStep({ id: 'b', condition: () => false, reason: 'below threshold' });
    expect(await step.run(ctx())).toEqual({ status: 'halted', reason: 'below threshold' });
  });

  it('a closed gate ends the run successfully and keeps later steps from running', async () => {
    const after = vi.fn();
    const workflow: Workflow = {
      id: 'wf',
      name: 'gate',
      steps: [
        branchStep({ id: 'gate', condition: () => false }),
        transformStep({ id: 'after', map: () => { after(); return {}; } }),
      ],
    };

    const record = await new Engine({ sleep: noSleep }).run(workflow);
    expect(record.status).toBe('succeeded');
    expect(record.haltedAt).toBe('gate');
    expect(record.steps).toHaveLength(1);
    expect(after).not.toHaveBeenCalled();
  });
});

describe('agentStep', () => {
  const lookup: Tool = {
    name: 'lookup',
    description: 'find a contact',
    run: async () => ({ found: true, tier: 'gold' }),
  };

  function scriptedModel(turns: Parameters<Model['next']>[0] extends never ? never : any[]): Model {
    let i = 0;
    return { next: async () => turns[i++] };
  }

  it('returns the final answer when the model needs no tools', async () => {
    const model = scriptedModel([{ type: 'final', output: { reply: 'done' } }]);
    const step = agentStep({ id: 'a', model, tools: [], prompt: () => 'hi' });
    expect(await step.run(ctx())).toEqual({ status: 'ok', output: { reply: 'done' } });
  });

  it('calls a tool and feeds the result back before finishing', async () => {
    const run = vi.fn().mockResolvedValue({ tier: 'gold' });
    const model = scriptedModel([
      { type: 'tool_call', tool: 'lookup', args: { id: 1 } },
      { type: 'final', output: { tier: 'gold' } },
    ]);
    const step = agentStep({
      id: 'a', model, tools: [{ ...lookup, run }], prompt: () => 'check',
    });

    const result = await step.run(ctx());
    expect(run).toHaveBeenCalledWith({ id: 1 });
    expect(result).toMatchObject({ status: 'ok' });
  });

  it('refuses a tool that was never handed to it', async () => {
    const model = scriptedModel([{ type: 'tool_call', tool: 'delete_everything', args: {} }]);
    const step = agentStep({ id: 'a', model, tools: [lookup], prompt: () => 'go' });

    const result = await step.run(ctx());
    expect(result).toMatchObject({ status: 'failed', retryable: false });
    expect((result as { error: string }).error).toContain('delete_everything');
  });

  it('stops a model that loops instead of answering', async () => {
    const model: Model = {
      next: async () => ({ type: 'tool_call', tool: 'lookup', args: {} }),
    };
    const step = agentStep({
      id: 'a', model, tools: [lookup], prompt: () => 'go', maxTurns: 3,
    });

    const result = await step.run(ctx());
    expect(result).toMatchObject({ status: 'failed', retryable: false });
    expect((result as { error: string }).error).toContain('3 turns');
  });

  it('tells the model about a failing tool instead of abandoning the run', async () => {
    const broken: Tool = {
      name: 'lookup',
      description: 'x',
      run: async () => { throw new Error('CRM timeout'); },
    };
    const model = scriptedModel([
      { type: 'tool_call', tool: 'lookup', args: {} },
      { type: 'final', output: { handled: true } },
    ]);
    const logs: string[] = [];
    const step = agentStep({ id: 'a', model, tools: [broken], prompt: () => 'go' });

    const result = await step.run(ctx({ log: (m) => logs.push(m) }));
    expect(result).toEqual({ status: 'ok', output: { handled: true } });
    expect(logs.some((l) => l.includes('CRM timeout'))).toBe(true);
  });
});
