import { describe, expect, it } from 'vitest';
import { signPayload, verifySignature } from '../src/webhook/signature';

const SECRET = 'whsec_test';
const BODY = JSON.stringify({ event: 'lead.created', id: 42 });
const NOW = 1_765_000_000_000;
const now = () => NOW;

describe('verifySignature', () => {
  it('accepts a signature this secret produced', () => {
    const header = signPayload(BODY, SECRET, NOW);
    expect(verifySignature(BODY, header, SECRET, { now })).toEqual({ valid: true });
  });

  it('rejects a signature made with a different secret', () => {
    const header = signPayload(BODY, 'other_secret', NOW);
    expect(verifySignature(BODY, header, SECRET, { now }))
      .toEqual({ valid: false, reason: 'bad-signature' });
  });

  it('rejects a body that changed after signing', () => {
    const header = signPayload(BODY, SECRET, NOW);
    const tampered = JSON.stringify({ event: 'lead.created', id: 99 });
    expect(verifySignature(tampered, header, SECRET, { now }).valid).toBe(false);
  });

  it('rejects a replay from outside the tolerance window', () => {
    const header = signPayload(BODY, SECRET, NOW - 10 * 60 * 1000);
    expect(verifySignature(BODY, header, SECRET, { now, toleranceSec: 300 }))
      .toEqual({ valid: false, reason: 'stale' });
  });

  it('accepts one from inside the window', () => {
    const header = signPayload(BODY, SECRET, NOW - 60 * 1000);
    expect(verifySignature(BODY, header, SECRET, { now, toleranceSec: 300 }).valid).toBe(true);
  });

  it('rejects a clock that is too far ahead, not just behind', () => {
    const header = signPayload(BODY, SECRET, NOW + 10 * 60 * 1000);
    expect(verifySignature(BODY, header, SECRET, { now, toleranceSec: 300 }))
      .toEqual({ valid: false, reason: 'stale' });
  });

  it.each([
    ['', 'empty'],
    ['nonsense', 'no separators'],
    ['v1=abc', 'no timestamp'],
    ['t=123', 'no signature'],
    ['t=abc,v1=def', 'timestamp is not a number'],
    ['t=1765000000,v1=zzzz', 'signature is not hex'],
  ])('rejects a malformed header (%s)', (header) => {
    expect(verifySignature(BODY, header, SECRET, { now }))
      .toEqual({ valid: false, reason: 'malformed' });
  });

  it('accepts an uppercase hex signature', () => {
    // Hex is case-insensitive, so a sender that emits upper case must work.
    // Only the signature value is uppercased: the key names stay as sent.
    const header = signPayload(BODY, SECRET, NOW).replace(
      /v1=([0-9a-f]+)/,
      (_m, hex: string) => `v1=${hex.toUpperCase()}`,
    );
    expect(header).toMatch(/v1=[0-9A-F]+$/);
    expect(verifySignature(BODY, header, SECRET, { now }).valid).toBe(true);
  });

  it('rejects a truncated signature instead of comparing different lengths', () => {
    const header = signPayload(BODY, SECRET, NOW).slice(0, -8);
    expect(verifySignature(BODY, header, SECRET, { now }))
      .toEqual({ valid: false, reason: 'bad-signature' });
  });
});
