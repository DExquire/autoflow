import express, { type Express, type Request, type Response } from 'express';
import { Engine } from '../engine/engine';
import { IdempotencyStore } from '../engine/idempotency';
import type { Payload, Workflow } from '../engine/types';
import { RunStore } from '../store/runStore';
import { report } from '../report/metrics';
import { verifySignature } from './signature';

export type ReceiverOptions = {
  secret: string;
  workflows: Workflow[];
  engine?: Engine;
  runs?: RunStore;
  idempotency?: IdempotencyStore;
  now?: () => number;
};

/**
 * HTTP front door for the workflows.
 *
 * The order of checks is deliberate: signature first, then idempotency, then
 * work. Verifying before parsing means an attacker cannot reach the engine at
 * all, and deduplicating before running means a provider's retry storm costs
 * one run rather than six.
 */
export function createReceiver(options: ReceiverOptions): Express {
  const engine = options.engine ?? new Engine();
  const runs = options.runs ?? new RunStore();
  const idempotency = options.idempotency ?? new IdempotencyStore();
  const byId = new Map(options.workflows.map((w) => [w.id, w]));

  const app = express();
  // The raw body is needed for the signature: re-serialising parsed JSON can
  // reorder keys or change spacing, and then the HMAC never matches.
  app.use(express.raw({ type: '*/*', limit: '1mb' }));

  app.post('/hooks/:workflowId', async (req: Request, res: Response) => {
    const workflow = byId.get(req.params.workflowId as string);
    if (!workflow) return res.status(404).json({ error: 'unknown workflow' });

    const raw = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : '';
    const header = req.get('x-signature') ?? '';

    const check = verifySignature(raw, header, options.secret, { now: options.now });
    if (!check.valid) return res.status(401).json({ error: check.reason });

    let payload: Payload;
    try {
      payload = JSON.parse(raw) as Payload;
    } catch {
      return res.status(400).json({ error: 'body is not json' });
    }

    const key = req.get('x-delivery-id') ?? `${workflow.id}:${header}`;
    const record = await idempotency.once(key, async () => {
      const result = await engine.run(workflow, payload);
      runs.save(result);
      return result;
    });

    // A duplicate is not an error: answering 200 is what stops the provider
    // retrying, which is the whole point of recognising it.
    return res.status(record.status === 'succeeded' ? 200 : 500).json({
      runId: record.runId,
      status: record.status,
      deduplicated: record.deduplicated ?? false,
    });
  });

  app.get('/reports/:workflowId', (req: Request, res: Response) => {
    res.json(report(req.params.workflowId as string, runs.all()));
  });

  app.get('/runs/:runId', (req: Request, res: Response) => {
    const found = runs.find(req.params.runId as string);
    return found ? res.json(found) : res.status(404).json({ error: 'not found' });
  });

  return app;
}
