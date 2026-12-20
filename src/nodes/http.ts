import type { Payload, Step, StepContext, StepResult } from '../engine/types';

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export type HttpStepConfig = {
  id: string;
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  /** Built from the context, so a step can use what earlier steps produced. */
  url: string | ((ctx: StepContext) => string);
  body?: (ctx: StepContext) => unknown;
  headers?: Record<string, string>;
  maxAttempts?: number;
  fetchImpl?: FetchLike;
  when?: (ctx: StepContext) => boolean;
};

/**
 * Calls an external API.
 *
 * Only 5xx, 429 and transport errors are reported retryable. A 4xx means the
 * other side understood the request and refused it, so sending it again three
 * more times changes nothing except the rate-limit counter.
 */
export function httpStep(config: HttpStepConfig): Step {
  const fetchImpl = config.fetchImpl ?? (globalThis.fetch as FetchLike);

  return {
    id: config.id,
    kind: 'http',
    maxAttempts: config.maxAttempts ?? 3,
    when: config.when,
    async run(ctx): Promise<StepResult> {
      const url = typeof config.url === 'function' ? config.url(ctx) : config.url;
      const method = config.method ?? 'GET';
      const payload = config.body ? config.body(ctx) : undefined;

      ctx.log(`${method} ${url}`);

      const response = await fetchImpl(url, {
        method,
        headers: {
          accept: 'application/json',
          ...(payload === undefined ? {} : { 'content-type': 'application/json' }),
          ...config.headers,
        },
        ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
      });

      if (!response.ok) {
        const retryable = response.status >= 500 || response.status === 429;
        const text = await response.text().catch(() => '');
        return {
          status: 'failed',
          error: `HTTP ${response.status}${text ? `: ${text.slice(0, 200)}` : ''}`,
          retryable,
        };
      }

      const data = (await response.json().catch(() => ({}))) as Payload;
      return { status: 'ok', output: { status: response.status, data } as Payload };
    },
  };
}
