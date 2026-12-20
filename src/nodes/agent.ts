import type { Json, Payload, Step, StepContext, StepResult } from '../engine/types';

/** What the model is allowed to do. Anything not listed here, it cannot call. */
export type Tool = {
  name: string;
  description: string;
  run(args: Payload): Promise<Payload>;
};

export type AgentTurn =
  | { type: 'tool_call'; tool: string; args: Payload }
  | { type: 'final'; output: Payload };

/** The model, reduced to the one thing the engine needs from it. */
export type Model = {
  next(messages: { role: 'user' | 'tool'; content: string }[]): Promise<AgentTurn>;
};

export type AgentConfig = {
  id: string;
  model: Model;
  tools: Tool[];
  prompt: (ctx: StepContext) => string;
  /** Hard ceiling on tool calls, so a confused model cannot loop forever. */
  maxTurns?: number;
  maxAttempts?: number;
  when?: (ctx: StepContext) => boolean;
};

/**
 * An AI step that can call tools before answering.
 *
 * Three guard rails, all of which exist because the model is not trustworthy
 * in the way ordinary code is:
 *
 * The tool list is a whitelist. The model names a tool; if that name is not
 * in the list the turn fails. It cannot reach anything it was not handed.
 *
 * There is a turn ceiling. A model that keeps calling the same tool because
 * it is not getting the answer it wants will do so until something stops it,
 * and an unbounded loop against a paid API is an expensive way to find out.
 *
 * A tool that throws is reported back to the model as a tool result rather
 * than killing the run, so it can try a different approach — but the failure
 * is logged either way, because "the agent worked around it" is exactly the
 * kind of thing you want to see afterwards.
 */
export function agentStep(config: AgentConfig): Step {
  const maxTurns = config.maxTurns ?? 6;
  const byName = new Map(config.tools.map((tool) => [tool.name, tool]));

  return {
    id: config.id,
    kind: 'agent',
    maxAttempts: config.maxAttempts ?? 2,
    when: config.when,
    async run(ctx): Promise<StepResult> {
      const messages: { role: 'user' | 'tool'; content: string }[] = [
        { role: 'user', content: config.prompt(ctx) },
      ];

      for (let turn = 1; turn <= maxTurns; turn++) {
        const step = await config.model.next(messages);

        if (!step || (step.type !== 'final' && step.type !== 'tool_call')) {
          // A model that returns something unrecognisable is a bug on the
          // model side; say so plainly rather than throwing a TypeError three
          // frames deep.
          return {
            status: 'failed',
            error: 'model returned a turn that was neither a tool call nor an answer',
            retryable: false,
          };
        }

        if (step.type === 'final') {
          ctx.log(`agent finished after ${turn} turn(s)`);
          return { status: 'ok', output: step.output };
        }

        const tool = byName.get(step.tool);
        if (!tool) {
          return {
            status: 'failed',
            error: `agent asked for unknown tool "${step.tool}"`,
            retryable: false,
          };
        }

        ctx.log(`agent -> ${tool.name}(${JSON.stringify(step.args)})`);

        try {
          const result = await tool.run(step.args);
          messages.push({ role: 'tool', content: JSON.stringify(result) });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          ctx.log(`tool ${tool.name} failed: ${message}`);
          messages.push({
            role: 'tool',
            content: JSON.stringify({ error: message } satisfies Record<string, Json>),
          });
        }
      }

      return {
        status: 'failed',
        error: `agent exceeded ${maxTurns} turns without an answer`,
        retryable: false,
      };
    },
  };
}
