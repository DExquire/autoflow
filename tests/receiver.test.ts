import { describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { createReceiver } from '../src/webhook/receiver';
import { signPayload } from '../src/webhook/signature';
import { Engine } from '../src/engine/engine';
import { RunStore } from '../src/store/runStore';
import { transformStep } from '../src/nodes/transform';
import { branchStep } from '../src/nodes/branch';
import type { Workflow } from '../src/engine/types';

const SECRET = 'whsec_test';
const NOW = 1_765_000_000_000;
const now = () => NOW;

const handled = vi.fn();

function workflow(): Workflow {
  return {
    id: 'lead',
    name: 'New lead',
    steps: [
      branchStep({
        id: 'qualify',
        condition: (ctx) => Number(ctx.input.budget ?? 0) >= 1000,
        reason: 'budget below threshold',
      }),
      transformStep({
        id: 'shape',
        map: (ctx) => {
          handled(ctx.input);
          return { contact: String(ctx.input.email ?? '') };
        },
      }),
    ],
  };
}

function app(extra: Partial<Parameters<typeof createReceiver>[0]> = {}) {
  return createReceiver({
    secret: SECRET,
    workflows: [workflow()],
    engine: new Engine({ sleep: () => Promise.resolve() }),
    runs: new RunStore(),
    now,
    ...extra,
  });
}

function send(server: ReturnType<typeof app>, body: object, headers: Record<string, string> = {}) {
  const raw = JSON.stringify(body);
  return request(server)
    .post('/hooks/lead')
    .set('content-type', 'application/json')
    .set('x-signature', signPayload(raw, SECRET, NOW))
    .set(headers)
    .send(raw);
}

describe('receiver', () => {
  it('runs the workflow for a properly signed delivery', async () => {
    const res = await send(app(), { email: 'a@b.test', budget: 5000 });
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('succeeded');
    expect(res.body.deduplicated).toBe(false);
  });

  it('turns away an unsigned request before the engine sees it', async () => {
    handled.mockClear();
    const res = await request(app())
      .post('/hooks/lead')
      .set('content-type', 'application/json')
      .send(JSON.stringify({ email: 'a@b.test', budget: 5000 }));

    expect(res.status).toBe(401);
    expect(handled).not.toHaveBeenCalled();
  });

  it('turns away a signature made with the wrong secret', async () => {
    const raw = JSON.stringify({ email: 'a@b.test', budget: 5000 });
    const res = await request(app())
      .post('/hooks/lead')
      .set('content-type', 'application/json')
      .set('x-signature', signPayload(raw, 'wrong', NOW))
      .send(raw);

    expect(res.status).toBe(401);
    expect(res.body.error).toBe('bad-signature');
  });

  it('turns away a replayed delivery from outside the window', async () => {
    const raw = JSON.stringify({ email: 'a@b.test', budget: 5000 });
    const res = await request(app())
      .post('/hooks/lead')
      .set('content-type', 'application/json')
      .set('x-signature', signPayload(raw, SECRET, NOW - 60 * 60 * 1000))
      .send(raw);

    expect(res.status).toBe(401);
    expect(res.body.error).toBe('stale');
  });

  it('runs the same delivery once, however many times it arrives', async () => {
    handled.mockClear();
    const server = app();
    const body = { email: 'a@b.test', budget: 5000 };

    const first = await send(server, body, { 'x-delivery-id': 'evt_1' });
    const second = await send(server, body, { 'x-delivery-id': 'evt_1' });
    const third = await send(server, body, { 'x-delivery-id': 'evt_1' });

    expect(handled).toHaveBeenCalledTimes(1);
    expect(first.body.deduplicated).toBe(false);
    expect(second.body.deduplicated).toBe(true);
    expect(third.body.runId).toBe(first.body.runId);
    // A duplicate still answers 200, which is what stops the sender retrying.
    expect(second.status).toBe(200);
  });

  it('treats a different delivery id as new work', async () => {
    handled.mockClear();
    const server = app();
    await send(server, { email: 'a@b.test', budget: 5000 }, { 'x-delivery-id': 'evt_1' });
    await send(server, { email: 'c@d.test', budget: 5000 }, { 'x-delivery-id': 'evt_2' });
    expect(handled).toHaveBeenCalledTimes(2);
  });

  it('skips the rest of the workflow when the lead does not qualify', async () => {
    handled.mockClear();
    const res = await send(app(), { email: 'a@b.test', budget: 10 });

    expect(res.status).toBe(200);
    expect(res.body.status).toBe('succeeded');
    expect(handled).not.toHaveBeenCalled();
  });

  it('404s an unknown workflow', async () => {
    const raw = JSON.stringify({});
    const res = await request(app())
      .post('/hooks/nope')
      .set('x-signature', signPayload(raw, SECRET, NOW))
      .send(raw);
    expect(res.status).toBe(404);
  });

  it('rejects a signed body that is not json', async () => {
    const raw = 'not json';
    const res = await request(app())
      .post('/hooks/lead')
      .set('content-type', 'application/json')
      .set('x-signature', signPayload(raw, SECRET, NOW))
      .send(raw);

    expect(res.status).toBe(400);
  });

  it('reports on the runs it has seen', async () => {
    const runs = new RunStore();
    const server = app({ runs });

    await send(server, { email: 'a@b.test', budget: 5000 }, { 'x-delivery-id': 'e1' });
    await send(server, { email: 'c@d.test', budget: 10 }, { 'x-delivery-id': 'e2' });

    const res = await request(server).get('/reports/lead');
    expect(res.status).toBe(200);
    expect(res.body.runs).toBe(2);
    expect(res.body.succeeded).toBe(2);
  });

  it('serves a single run by id, and 404s one it does not have', async () => {
    const runs = new RunStore();
    const server = app({ runs });
    const posted = await send(server, { email: 'a@b.test', budget: 5000 }, { 'x-delivery-id': 'e9' });

    const found = await request(server).get(`/runs/${posted.body.runId}`);
    expect(found.status).toBe(200);
    expect(found.body.steps).toHaveLength(2);

    expect((await request(server).get('/runs/nope')).status).toBe(404);
  });
});
