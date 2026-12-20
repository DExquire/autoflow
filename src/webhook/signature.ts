import { createHmac, timingSafeEqual } from 'node:crypto';

export type VerifyResult =
  | { valid: true }
  | { valid: false; reason: 'malformed' | 'stale' | 'bad-signature' };

/**
 * Verifies an HMAC webhook signature of the shape `t=<unix>,v1=<hex>`.
 *
 * Two details matter and are easy to skip.
 *
 * The timestamp is signed along with the body and checked against a window.
 * Without that, anyone who captures one valid request can replay it forever,
 * and the signature stays perfectly valid.
 *
 * The comparison is constant-time. A plain `===` leaks, through how long it
 * takes to fail, how much of the signature was right, which is enough to
 * recover it byte by byte.
 */
export function verifySignature(
  rawBody: string,
  header: string,
  secret: string,
  options: { toleranceSec?: number; now?: () => number } = {},
): VerifyResult {
  const toleranceSec = options.toleranceSec ?? 300;
  const now = options.now ?? Date.now;

  const parts = new Map<string, string>();
  for (const chunk of header.split(',')) {
    const index = chunk.indexOf('=');
    if (index > 0) parts.set(chunk.slice(0, index).trim(), chunk.slice(index + 1).trim());
  }

  const timestamp = parts.get('t');
  const provided = parts.get('v1');
  if (!timestamp || !provided || !/^\d+$/.test(timestamp) || !/^[0-9a-f]+$/i.test(provided)) {
    return { valid: false, reason: 'malformed' };
  }

  const ageSec = Math.abs(Math.floor(now() / 1000) - Number(timestamp));
  if (ageSec > toleranceSec) return { valid: false, reason: 'stale' };

  const expected = createHmac('sha256', secret)
    .update(`${timestamp}.${rawBody}`)
    .digest('hex');

  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(provided.toLowerCase(), 'utf8');
  if (a.length !== b.length) return { valid: false, reason: 'bad-signature' };

  return timingSafeEqual(a, b) ? { valid: true } : { valid: false, reason: 'bad-signature' };
}

/** Builds the header a sender would attach. Used by the tests and the demo. */
export function signPayload(rawBody: string, secret: string, atMs: number = Date.now()): string {
  const timestamp = Math.floor(atMs / 1000);
  const signature = createHmac('sha256', secret)
    .update(`${timestamp}.${rawBody}`)
    .digest('hex');
  return `t=${timestamp},v1=${signature}`;
}
