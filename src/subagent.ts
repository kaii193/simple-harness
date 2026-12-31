import { Harness, type HarnessOptions, type Limits, type RunOptions } from "./harness.ts";
import { type Model, ModelError } from "./model.ts";
import { type Policy, riskPolicy } from "./policy.ts";
import { object } from "./schema.ts";
import { SqliteStore, type Store } from "./store.ts";
import { defineTool, type Tool, type ToolContext, ToolError, WaitsForPerson } from "./tools.ts";
import { Risk, type RunResult } from "./types.ts";

export interface SubagentOptions extends Pick<HarnessOptions, "model" | "system" | "policy" | "verifier" | "sinks" | "context"> {
  name: string;
  description: string;
  tools: Iterable<Tool>;
  limits?: Partial<Limits>;
  store?: Store;
}

const MAX_TASK_CHARS = 4_000;
const DEFAULT_MINUTES = 5;

export function subagentTool({ name, description, model, policy = riskPolicy(), limits, store, ...options }: SubagentOptions): Tool {
  const maxMs = limits?.maxMs ?? DEFAULT_MINUTES * 60_000;
  const helperIn = (sessions: Store, context: ToolContext) => new Harness({
    ...options, store: sessions, model: withinBudget(model, context), policy: store ? policy : withoutAsking(policy), limits: { ...limits, maxMs } });
  return defineTool({
    name,
    description,
    parameters: object({ task: {
      type: "string", minLength: 1, maxLength: MAX_TASK_CHARS, description: "Everything the helper needs to know; it cannot see this conversation.",
    } }, ["task"]),
    risk: Risk.Read,
    delegates: Boolean(store),
    timeoutMs: maxMs,
    async run({ task }, context) {
      if (store) return report(await startedOrContinued(helperIn(store, context), task, context));
      const temporary = new SqliteStore();
      try {
        return report(await helperIn(temporary, context).run(task, runOptions(context)));
      } finally {
        temporary.close();
      }
    },
  });
}

async function startedOrContinued(helper: Harness, task: string, context: ToolContext): Promise<RunResult> {
  const { idempotencyKey: sessionId, decision } = context;
  const options = runOptions(context);
  if (!(await helper.store.load(sessionId))) return helper.run(task, { ...options, sessionId });
  const result = await helper.resume(sessionId, options);
  if (!decision || result.approval?.id !== decision.approval) return result;
  return helper.answer(sessionId, decision.approval, decision.accept, options);
}

function report({ status, text, error, approval, receipts }: RunResult) {
  if (approval) throw new WaitsForPerson(approval);
  if (!text && !receipts.length) throw new ToolError(`the helper gave no answer: ${error ?? status}`);
  return {
    answer: text,
    complete: status === "done",
    ...(status !== "done" && { problem: error ?? status }),
    ...(receipts.length && { receipts: receipts.map(({ tool, outcome, result }) => ({ tool, outcome, result })) }),
  };
}

function runOptions({ actor, secrets, signal }: ToolContext): RunOptions {
  return { actor, secrets, signal, onText: () => {} };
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
