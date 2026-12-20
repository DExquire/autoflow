import type { Payload, Step, StepContext } from '../engine/types';

export type TransformConfig = {
  id: string;
  map: (ctx: StepContext) => Payload;
  when?: (ctx: StepContext) => boolean;
};

/**
 * Reshapes data between two systems.
 *
 * In practice this is most of the work in an integration: a CRM wants
 * `first_name`, the form sends `firstName`, the accounting system wants the
 * amount in kopiykas and the ad platform sends a string with a comma in it.
 */
export function transformStep(config: TransformConfig): Step {
  return {
    id: config.id,
    kind: 'transform',
    maxAttempts: 1,
    when: config.when,
    async run(ctx) {
      try {
        return { status: 'ok', output: config.map(ctx) };
      } catch (error) {
        // A mapping error is a bug in the mapping, not a blip. Retrying it
        // would fail identically three times and hide the real cause.
        return {
          status: 'failed',
          error: error instanceof Error ? error.message : String(error),
          retryable: false,
        };
      }
    },
  };
}
