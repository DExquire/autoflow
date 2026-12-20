/**
 * A runnable example: a lead arrives by webhook, gets qualified, enriched by
 * an agent, and pushed to a CRM — with one flaky API and one duplicate
 * delivery, so the retry and idempotency paths actually fire.
 *
 *   npm run demo
 */
import { Engine } from '../src/engine/engine';
import { IdempotencyStore } from '../src/engine/idempotency';
import type { Payload, Workflow } from '../src/engine/types';
import { agentStep, type Model, type Tool } from '../src/nodes/agent';
import { branchStep } from '../src/nodes/branch';
import { httpStep } from '../src/nodes/http';
import { transformStep } from '../src/nodes/transform';
import { report } from '../src/report/metrics';
import { RunStore } from '../src/store/runStore';

// ── A CRM that fails the first time, the way they do ────────────────────────
let crmCalls = 0;
const flakyCrm = async (_url: string, _init?: RequestInit): Promise<Response> => {
  crmCalls += 1;
  const fail = crmCalls === 1;
  return {
    ok: !fail,
    status: fail ? 503 : 201,
    json: async () => ({ id: 'contact_8812' }),
    text: async () => (fail ? 'upstream unavailable' : ''),
  } as unknown as Response;
};

// ── A scripted "model" so the demo runs with no API key ─────────────────────
const enrich: Tool = {
  name: 'company_lookup',
  description: 'Look a company up by its email domain',
  async run(args) {
    return { domain: String(args.domain), employees: 240, industry: 'logistics' };
  },
};

const model: Model = {
  next: (() => {
    let turn = 0;
    return async () => {
      turn += 1;
      return turn === 1
        ? { type: 'tool_call' as const, tool: 'company_lookup', args: { domain: 'acme.ua' } }
        : {
            type: 'final' as const,
            output: { segment: 'mid-market', industry: 'logistics' } as Payload,
          };
    };
  })(),
};

// ── The workflow ────────────────────────────────────────────────────────────
const leadWorkflow: Workflow = {
  id: 'lead-to-crm',
  name: 'Lead → CRM',
  steps: [
    branchStep({
      id: 'qualify',
      condition: (ctx) => Number(ctx.input.budget ?? 0) >= 1_000,
      reason: 'budget below 1000',
    }),
    agentStep({
      id: 'enrich',
      model,
      tools: [enrich],
      prompt: (ctx) => `Segment this lead: ${JSON.stringify(ctx.input)}`,
    }),
    transformStep({
      id: 'shape',
      map: (ctx) => ({
        first_name: String(ctx.input.name ?? '').split(' ')[0] ?? '',
        email: String(ctx.input.email ?? ''),
        segment: String((ctx.outputs.enrich as Payload | undefined)?.segment ?? 'unknown'),
      }),
    }),
    httpStep({
      id: 'crm',
      method: 'POST',
      url: 'https://crm.example.test/contacts',
      body: (ctx) => ctx.outputs.shape,
      fetchImpl: flakyCrm,
      maxAttempts: 3,
    }),
  ],
};

async function main() {
  const engine = new Engine({ sleep: () => Promise.resolve(), backoffBaseMs: 1 });
  const runs = new RunStore();
  const idempotency = new IdempotencyStore();

  const deliver = (id: string, payload: Payload) =>
    idempotency.once(id, async () => {
      const record = await engine.run(leadWorkflow, payload);
      runs.save(record);
      return record;
    });

  const good: Payload = { name: 'Olena Koval', email: 'olena@acme.ua', budget: 8_000 };

  console.log('1. a qualified lead');
  const first = await deliver('evt_1', good);
  for (const step of first.steps) {
    console.log(`   ${step.stepId.padEnd(8)} ${step.status.padEnd(8)} attempts=${step.attempts}`);
  }
  console.log(`   -> ${first.status}, crm called ${crmCalls}x (first one 503'd)\n`);

  console.log('2. the same delivery again');
  const again = await deliver('evt_1', good);
  console.log(`   -> ${again.status}, deduplicated=${again.deduplicated}, crm still ${crmCalls}x\n`);

  console.log('3. a lead that does not qualify');
  const small = await deliver('evt_2', { name: 'Ihor', email: 'i@b.ua', budget: 50 });
  console.log(`   -> ${small.status}, halted at "${small.haltedAt}", ${small.steps.length} step ran\n`);

  console.log('report');
  const r = report('lead-to-crm', runs.all());
  console.log(`   runs=${r.runs} succeeded=${r.succeeded} failed=${r.failed}`);
  console.log(`   flaky steps: ${JSON.stringify(r.flakySteps)}`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
