import { Harness, type HarnessOptions, type Limits } from "./harness.ts";
import { type Model, ModelError } from "./model.ts";
import { type Policy, riskPolicy } from "./policy.ts";
import { object } from "./schema.ts";
import { SqliteStore } from "./store.ts";
import { defineTool, type Tool, type ToolContext, ToolError } from "./tools.ts";
import { Risk } from "./types.ts";

export interface SubagentOptions extends Pick<HarnessOptions, "model" | "system" | "policy" | "verifier" | "sinks" | "context"> {
  name: string;
  description: string;
  tools: Iterable<Tool>;
  limits?: Partial<Limits>;
}

const MAX_TASK_CHARS = 4_000;
const DEFAULT_MINUTES = 5;

export function subagentTool({ name, description, model, policy, limits, ...options }: SubagentOptions): Tool {
  const maxMs = limits?.maxMs ?? DEFAULT_MINUTES * 60_000;
  return defineTool({
    name,
    description,
    parameters: object({ task: {
      type: "string", minLength: 1, maxLength: MAX_TASK_CHARS, description: "Everything the helper needs to know; it cannot see this conversation.",
    } }, ["task"]),
    risk: Risk.Read,
    timeoutMs: maxMs,
    async run({ task }, context) {
      const store = new SqliteStore();
      try {
        const harness = new Harness({
          ...options, store, model: withinBudget(model, context), policy: withoutAsking(policy ?? riskPolicy()), limits: { ...limits, maxMs } });
        const { actor, secrets, signal } = context;
        const { status, text, error } = await harness.run(task, { actor, secrets, signal, onText: () => {} });
        if (!text) throw new ToolError(`the helper gave no answer: ${error ?? status}`);
        if (status === "done") return { answer: text, complete: true };
        return { answer: text, complete: false, problem: error ?? status };
      } finally {
        store.close();
      }
    },
  });
}

function withinBudget(model: Model, { budget }: ToolContext): Model {
  return {
    async complete(request) {
      if (budget.tokensLeft() <= 0) throw new ModelError("the token budget of the whole question is used up");
      const reply = await model.complete(request);
      budget.spend(reply);
      return reply;
    },
  };
}

function withoutAsking(policy: Policy): Policy {
  return async (tool, args, session) => {
    const decision = await policy(tool, args, session);
    if (decision.action !== "ask") return decision;
    return { action: "deny", reason: "a helper cannot ask the person; put what should be done in your answer instead" };
  };
}
