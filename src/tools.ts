import { type Infer, type ObjectSchema, validate } from "./schema.ts";
import { type Args, type ModelCall, type PendingApproval, Risk, type TokenSplit } from "./types.ts";

/** The tool certainly did not do its job. The message is shown to the model. */
export class ToolError extends Error {}

/**
 * The action may or may not have happened. The message is shown to the model.
 * Any other error thrown by a write is treated the same way, but only its name is shown,
 * because its text could carry a credential.
 */
export class OutcomeUnknown extends Error {}

export class WaitsForPerson extends Error {
  readonly approval: PendingApproval;

  constructor(approval: PendingApproval) {
    super(approval.summary);
    this.approval = approval;
  }
}

export interface PersonDecision {
  approval: string;
  accept: boolean;
}

export interface ToolContext {
  actor: string;
  sessionId: string;
  /** Stays the same when a call is repeated after a crash. Pass it to your backend. */
  idempotencyKey: string;
  /** Aborts at the deadline or when the caller cancels. */
  signal: AbortSignal;
  secrets: Readonly<Record<string, string>>;
  budget: Budget;
  decision?: PersonDecision;
}

export interface Budget {
  tokensLeft(): number;
  spend(used: { tokens: number; split?: TokenSplit }): void;
}

export interface ToolSpec {
  name: string;
  description: string;
  parameters: ObjectSchema;
}

export interface Tool<A = any> extends ToolSpec {
  run(args: A, context: ToolContext): unknown;
  /** May depend on the arguments. */
  risk: Risk | ((args: A) => Risk);
  /** True only when repeating the call with the same idempotencyKey is harmless. */
  idempotent?: boolean;
  /** Keep a receipt even for a read. Writes always leave one. */
  record?: boolean;
  checksItself?: boolean;
  delegates?: boolean;
  /** What a person reads before approving. Built by code, not by the model. */
  summary?(args: A): string;
  timeoutMs?: number;
}

/** Gives `run`, `risk` and `summary` arguments typed from the schema. */
export function defineTool<const P extends ObjectSchema>(tool: Omit<Tool<Infer<P>>, "parameters"> & { parameters: P }): Tool {
  return tool;
}

export function riskOf(tool: Tool, args: Args): Risk {
  try {
    const risk = typeof tool.risk === "function" ? tool.risk(args) : tool.risk;
    return isRisk(risk) ? risk : Risk.Irreversible;
  } catch {
    return Risk.Irreversible;
  }
}

function isRisk(value: unknown): value is Risk {
  return Object.values(Risk).some((risk) => risk === value);
}

export class ToolRegistry {
  readonly #tools = new Map<string, Tool>();

  constructor(tools: Iterable<Tool>) {
    for (const tool of tools) {
      if (this.#tools.has(tool.name)) throw new Error(`duplicate tool: ${tool.name}`);
      if (typeof tool.risk !== "function" && !isRisk(tool.risk)) throw new Error(`tool ${tool.name} needs a risk: a Risk level or a function that returns one`);
      this.#tools.set(tool.name, tool);
    }
  }

  specs(): ToolSpec[] {
    return [...this.#tools.values()].map(({ name, description, parameters }) => ({ name, description, parameters }));
  }

  /** The tool, or the reason this call cannot be run. */
  resolve(call: ModelCall): Tool | string {
    const tool = this.#tools.get(call.name);
    if (!tool) return `there is no tool named ${call.name}`;
    return call.parseError ?? (tool.checksItself ? null : validate(call.arguments, tool.parameters)) ?? tool;
  }
}
