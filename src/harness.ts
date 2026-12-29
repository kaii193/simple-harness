import { randomUUID } from "node:crypto";
import { type ContextBuilder, recentWindow } from "./context.ts";
import { redact, type Sink } from "./events.ts";
import type { Model } from "./model.ts";
import { type Decision, type Policy, riskPolicy } from "./policy.ts";
import { canonical, Conflict, SqliteStore, type Store } from "./store.ts";
import { OutcomeUnknown, riskOf, type Tool, ToolError, ToolRegistry } from "./tools.ts";
import { type Args, type Outcome, Risk, type RunResult, type Session, type ToolCall, type TokenSplit } from "./types.ts";

export interface Limits {
  maxSteps: number;
  maxTokens: number;
  maxMs: number;
  maxVerifyRounds: number;
  maxSameFailure: number;
  maxToolChars: number;
  modelTimeoutMs: number;
  toolTimeoutMs: number;
  approvalTtlMs: number;
  leaseMs: number;
}

export const DEFAULT_LIMITS: Limits = {
  maxSteps: 40,
  maxTokens: 500_000,
  maxMs: 30 * 60_000,
  maxVerifyRounds: 3,
  maxSameFailure: 3,
  maxToolChars: 20_000,
  modelTimeoutMs: 120_000,
  toolTimeoutMs: 60_000,
  approvalTtlMs: 10 * 60_000,
  leaseMs: 30_000,
};

export type Verdict = { ok: true } | { ok: false; feedback: string };

/** Looks for evidence that the work is done. It should check the world, not the model's wording. */
export type Verifier = (session: Readonly<Session>) => Verdict | Promise<Verdict>;

export interface ToolCallInfo {
  tool: string;
  args: Args;
  callId: string;
  sessionId: string;
  actor: string;
}

export interface Hooks {
  beforeTool?: (call: ToolCallInfo) => void | Promise<void>;
  afterTool?: (call: ToolCallInfo & { outcome: Outcome; result: unknown }) => void | Promise<void>;
}

export interface HarnessOptions {
  model: Model;
  tools?: Iterable<Tool>;
  system?: string;
  policy?: Policy;
  verifier?: Verifier;
  store?: Store;
  sinks?: Sink[];
  limits?: Partial<Limits>;
  context?: ContextBuilder;
  hooks?: Hooks;
}

export interface RunOptions {
  /** Who the run acts for. Take it from your own login, never from the model. */
  actor: string;
  /** Handed to tools only. Never stored, logged or shown to the model. */
  secrets?: Record<string, string>;
  signal?: AbortSignal;
  onText?: (text: string) => void;
}

type LeasedOptions = RunOptions & { owner: string };

const LEASE_RENEWALS_PER_TERM = 3;
const INTERRUPTED = "interrupted before the result was saved";
const CUT_CALL = "not run: your reply was cut off before this call was complete; make it shorter or split it";
const CUT_ERRORS = { length: "the model reached its length limit", filter: "the provider's content filter stopped the model" };
const ASK_FOR_REST = "Your last reply was cut off. Continue exactly where it stopped.";

class DeadlineExceeded extends OutcomeUnknown {}

/**
 * The model proposes, code permits, evidence decides when it is done.
 *
 * A Harness holds no run state, so any process with the same store can continue a session.
 */
export class Harness {
  readonly store: Store;
  readonly limits: Limits;
  readonly #model: Model;
  readonly #tools: ToolRegistry;
  readonly #system: string;
  readonly #policy: Policy;
  readonly #verifier: Verifier | undefined;
  readonly #sinks: Sink[];
  readonly #context: ContextBuilder;
  readonly #hooks: Hooks;

  constructor(options: HarnessOptions) {
    this.#model = options.model;
    this.#tools = new ToolRegistry(options.tools ?? []);
    this.#system = options.system ?? "";
    this.#policy = options.policy ?? riskPolicy();
    this.#verifier = options.verifier;
    this.#sinks = options.sinks ?? [];
    this.#context = options.context ?? recentWindow();
    this.#hooks = options.hooks ?? {};
    this.store = options.store ?? new SqliteStore();
    this.limits = { ...DEFAULT_LIMITS, ...options.limits };
  }

  // --- entry points ---------------------------------------------------------------------------

  async run(goal: string, options: RunOptions & { sessionId?: string }): Promise<RunResult> {
    const session: Session = {
      id: options.sessionId ?? randomUUID(), actor: options.actor, status: "running",
      messages: [{ role: "user", content: goal }], pending: [], startedCall: null, receipts: [],
      usage: { steps: 0, tokens: 0, ms: 0 }, totalTokens: 0, callCount: 0, verifyRounds: 0,
      failing: null, error: null, version: 0,
    };
    return this.#leased(session.id, options, async (leased) => {
      await this.#save(session, leased);
      await this.#emit(session, "run_started");
      return this.#drive(session, leased);
    });
  }

  /** Continue after a crash, a cancel, a model failure or an approval. */
  async resume(sessionId: string, options: RunOptions): Promise<RunResult> {
    return this.#leasedSession(sessionId, options, (session, leased) => this.#continue(session, leased));
  }

  /** The next message in the same conversation. An unanswered approval is dropped; the budget restarts. */
  async send(sessionId: string, text: string, options: RunOptions): Promise<RunResult> {
    return this.#leasedSession(sessionId, options, async (session, leased) => {
      for (const call of [...session.pending]) {
        if (call.id === session.startedCall) {
          await this.#finish(session, call, "unknown", INTERRUPTED);
        } else {
          await this.store.decideApproval(approvalId(session, call), session.actor, false);
          await this.#finish(session, call, "failed", "not run: the person sent a new message instead");
        }
      }
      session.messages.push({ role: "user", content: text });
      session.usage = { steps: 0, tokens: 0, ms: 0 };
      session.verifyRounds = 0;
      session.failing = null;
      return this.#drive(session, leased);
    });
  }

  /** Record a person's decision and carry on. Call it from your UI, never from a tool. */
  async answer(sessionId: string, approval: string, accept: boolean, options: RunOptions): Promise<RunResult> {
    return this.#leasedSession(sessionId, options, async (session, leased) => {
      const waiting = session.pending[0];
      if (!waiting || approval !== approvalId(session, waiting)) {
        throw new Error("the session is not waiting for this approval");
      }
      const recorded = await this.store.decideApproval(approval, options.actor, accept);
      await this.#emit(session, "approval_answered", { approval, accept, recorded });
      return this.#continue(session, leased);
    });
  }

  // --- the loop -------------------------------------------------------------------------------

  async #continue(session: Session, options: LeasedOptions): Promise<RunResult> {
    if (session.status === "done" || session.status === "unverified") return this.#result(session);
    session.failing = null;
    return this.#drive(session, options);
  }

  async #drive(session: Session, options: LeasedOptions): Promise<RunResult> {
    session.status = "running";
    session.error = null;
    while (session.status === "running") {
      const began = performance.now();
      const [call] = session.pending;
      const last = session.messages.at(-1);
      if (options.signal?.aborted) session.status = "cancelled";
      else if (call) await this.#settle(session, call, options);
      else if (last?.role === "assistant" && last.cutShort) session.messages.push({ role: "user", content: ASK_FOR_REST });
      else if (last?.role === "assistant") await this.#verify(session);
      else if (this.#withinBudget(session)) await this.#think(session, options);
      session.usage.ms += performance.now() - began;
      await this.#save(session, options);
    }
    await this.#emit(session, "run_stopped", {
      status: session.status, error: session.error, usage: session.usage });
    return this.#result(session);
  }

  #withinBudget(session: Session): boolean {
    const { steps, tokens, ms } = session.usage;
    const { maxSteps, maxTokens, maxMs } = this.limits;
    const over = steps >= maxSteps ? `${maxSteps} model calls`
      : tokens >= maxTokens ? `${maxTokens} tokens`
      : ms >= maxMs ? `${maxMs} ms`
      : null;
    if (!over) return true;
    session.status = "budget";
    session.error = `reached the limit of ${over}`;
    return false;
  }

  async #think(session: Session, options: RunOptions): Promise<void> {
    let reply;
    try {
      reply = await withDeadline(this.limits.modelTimeoutMs, options.signal, (signal) =>
        this.#model.complete({
          messages: this.#context(this.#system, session.messages), tools: this.#tools.specs(), signal,
          ...(options.onText && { onText: options.onText }),
        }));
    } catch (error) {
      session.status = options.signal?.aborted ? "cancelled" : "error";
      session.error = describe(error);
      return;
    }
    session.usage.steps += 1;
    session.usage.tokens += reply.tokens;
    session.totalTokens += reply.tokens;
    if (reply.split) session.usage.split = sumOf(session.usage.split, reply.split);
    const { cutShort } = reply;
    // Our own ids: unique for the whole session, so approvals and idempotency keys never collide.
    const toolCalls = reply.toolCalls.map((call): ToolCall => ({
      ...call, id: `call_${++session.callCount}`, ...(cutShort && { parseError: CUT_CALL }) }));
    session.messages.push({ role: "assistant", content: reply.text, toolCalls, ...(cutShort && { cutShort }) });
    session.pending = [...toolCalls];
    await this.#emit(session, "model_replied", {
      tokens: reply.tokens, tools: toolCalls.map((call) => call.name), ...(reply.split && { split: reply.split }), ...(cutShort && { cutShort }) });
    if (cutShort && !toolCalls.length) {
      session.status = "cut_short";
      session.error = CUT_ERRORS[cutShort];
    }
  }

  async #verify(session: Session): Promise<void> {
    let verdict: Verdict;
    try {
      verdict = this.#verifier ? await this.#verifier(session) : { ok: true };
    } catch (error) {
      verdict = { ok: false, feedback: `the check itself failed: ${describe(error)}` };
    }
    await this.#emit(session, "verified", { ...verdict });
    if (verdict.ok) {
      session.status = "done";
      return;
    }
    session.verifyRounds += 1;
    if (session.verifyRounds >= this.limits.maxVerifyRounds) {
      session.status = "unverified";
      session.error = verdict.feedback;
    } else {
      session.messages.push({ role: "user", content: `Not done yet. The check says:\n${verdict.feedback}` });
    }
  }

  async #settle(session: Session, call: ToolCall, options: LeasedOptions): Promise<void> {
    const tool = this.#tools.resolve(call);
    const wasStarted = session.startedCall === call.id;
    if (typeof tool === "string") {
      return this.#finish(session, call, wasStarted ? "unknown" : "failed", wasStarted ? INTERRUPTED : tool);
    }
    const writes = riskOf(tool, call.arguments) > Risk.Read;

    const info: ToolCallInfo = {
      tool: tool.name, args: call.arguments, callId: call.id, sessionId: session.id, actor: session.actor };
    if (wasStarted) {
      // An earlier process stopped between starting this call and saving its result.
      if (writes && !tool.idempotent) {
        return this.#finish(session, call, "unknown", INTERRUPTED);
      }
    } else {
      const decision = await this.#decide(tool, call, session);
      if (decision.action === "deny") return this.#finish(session, call, "failed", `not allowed: ${decision.reason}`);
      if (decision.action === "ask" && !(await this.#approved(session, call, tool))) return;
      const problem = await this.#prepare(info, options);
      if (problem) return this.#finish(session, call, "failed", `not run: ${problem}`);
      await this.#emit(session, "tool_started", { callId: call.id, tool: tool.name, arguments: call.arguments });
      // Saved before acting: if another process already took this session, save() throws here
      // and the action is not run twice.
      session.startedCall = call.id;
      await this.#save(session, options);
    }

    let outcome: Outcome = "done";
    let output: unknown;
    try {
      output = await withDeadline(tool.timeoutMs ?? this.limits.toolTimeoutMs, options.signal, (signal) =>
        tool.run(call.arguments, {
          actor: session.actor, sessionId: session.id, idempotencyKey: `${session.id}:${call.id}`,
          signal, secrets: options.secrets ?? {},
        })) ?? null;
      JSON.stringify(output);
    } catch (error) {
      outcome = error instanceof ToolError || !writes ? "failed" : "unknown";
      output = error instanceof ToolError || error instanceof OutcomeUnknown ? error.message
        : error instanceof Error ? error.name : "error";
    }
    await this.#report(session, { ...info, outcome, result: output }, options);
    await this.#finish(session, call, outcome, output);
  }

  async #prepare(info: ToolCallInfo, options: RunOptions): Promise<string | null> {
    try {
      await withDeadline(this.limits.toolTimeoutMs, options.signal, () => this.#hooks.beforeTool?.(info));
      return null;
    } catch (error) {
      return error instanceof ToolError ? error.message : "the check before this tool failed";
    }
  }

  async #report(session: Session, info: ToolCallInfo & { outcome: Outcome; result: unknown }, options: RunOptions): Promise<void> {
    try {
      await withDeadline(this.limits.toolTimeoutMs, options.signal, () => this.#hooks.afterTool?.(info));
    } catch (error) {
      await this.#emit(session, "hook_failed", { callId: info.callId, tool: info.tool, error: error instanceof Error ? error.name : "error" });
    }
  }

  async #decide(tool: Tool, call: ToolCall, session: Session): Promise<Decision> {
    try {
      return await this.#policy(tool, call.arguments, session);
    } catch {
      return { action: "deny", reason: "the policy check failed" };
    }
  }

  /** True when the call may run now. Otherwise the session waits, or the call is closed. */
  async #approved(session: Session, call: ToolCall, tool: Tool): Promise<boolean> {
    const id = approvalId(session, call);
    const args = call.arguments;
    const found = await this.store.approval(id);
    if (!found) {
      await this.store.requestApproval({
        id, sessionId: session.id, actor: session.actor, tool: tool.name, args,
        summary: tool.summary?.(args) ?? `${tool.name} ${JSON.stringify(args)}`, ttlMs: this.limits.approvalTtlMs,
      });
      await this.#emit(session, "approval_requested", { approval: id, tool: tool.name });
    }
    if (!found || found.state === "pending") {
      session.status = "waiting";
      return false;
    }
    if (await this.store.useApproval(id, session.actor, tool.name, args)) return true;
    const reason = found.state === "rejected" ? "the person said no"
      : found.state === "expired" ? "the approval expired"
      : "the approval is no longer valid";
    await this.#finish(session, call, "failed", `not run: ${reason}`);
    return false;
  }

  // --- helpers --------------------------------------------------------------------------------

  async #leasedSession(
    sessionId: string, options: RunOptions, work: (session: Session, leased: LeasedOptions) => Promise<RunResult>,
  ): Promise<RunResult> {
    await this.#owned(sessionId, options.actor);
    return this.#leased(sessionId, options, async (leased) => work(await this.#owned(sessionId, options.actor), leased));
  }

  async #leased(
    sessionId: string, options: RunOptions, work: (leased: LeasedOptions) => Promise<RunResult>,
  ): Promise<RunResult> {
    const owner = randomUUID();
    await this.#holdLease(sessionId, owner);
    const lost = new AbortController();
    const renewal = setInterval(() => {
      this.#holdLease(sessionId, owner).catch((error: unknown) => lost.abort(error));
    }, this.limits.leaseMs / LEASE_RENEWALS_PER_TERM);
    const signal = options.signal ? AbortSignal.any([options.signal, lost.signal]) : lost.signal;
    try {
      return await work({ ...options, signal, owner });
    } finally {
      clearInterval(renewal);
      await this.store.releaseLease(sessionId, owner);
    }
  }

  async #holdLease(sessionId: string, owner: string): Promise<void> {
    const isHeld = await this.store.acquireLease(sessionId, owner, this.limits.leaseMs);
    if (!isHeld) throw new Conflict(`session ${sessionId} is being run by another process`);
  }

  async #save(session: Session, { owner }: LeasedOptions): Promise<void> {
    await this.#holdLease(session.id, owner);
    await this.store.save(session);
  }

  async #finish(session: Session, call: ToolCall, outcome: Outcome, result: unknown): Promise<void> {
    let content = JSON.stringify({ outcome, result });
    if (content.length > this.limits.maxToolChars) {
      content = `${content.slice(0, this.limits.maxToolChars)}... [cut, ${content.length} characters in total]`;
    }
    session.messages.push({ role: "tool", toolCallId: call.id, name: call.name, content });
    session.pending = session.pending.slice(1);
    session.startedCall = null;

    const tool = this.#tools.resolve(call);
    const needsReceipt = typeof tool === "string" ? outcome === "unknown"
      : tool.record || riskOf(tool, call.arguments) > Risk.Read;
    if (needsReceipt) {
      session.receipts.push({ callId: call.id, tool: call.name, outcome, result });
    }

    if (outcome === "done") {
      session.failing = null;
    } else {
      const key = canonical([call.name, call.arguments]);
      const count = session.failing?.key === key ? session.failing.count + 1 : 1;
      session.failing = { key, count };
      if (count >= this.limits.maxSameFailure) {
        session.status = "stuck";
        session.error = `${call.name} failed ${count} times in a row: ${String(result)}`;
      }
    }
    await this.#emit(session, "tool_finished", { callId: call.id, tool: call.name, outcome });
  }

  async #owned(sessionId: string, actor: string): Promise<Session> {
    const session = await this.store.load(sessionId);
    if (!session || session.actor !== actor) throw new Error("no such session for this actor");
    return session;
  }

  async #result(session: Session): Promise<RunResult> {
    const last = session.messages.findLast((message) => message.role === "assistant");
    const [call] = session.pending;
    const found = session.status === "waiting" && call ? await this.store.approval(approvalId(session, call)) : null;
    return {
      sessionId: session.id, status: session.status, text: last?.content ?? "", receipts: [...session.receipts],
      usage: { ...session.usage }, totalTokens: session.totalTokens, error: session.error,
      approval: found && { id: found.id, tool: found.tool, summary: found.summary, expiresAt: found.expiresAt },
    };
  }

  async #emit(session: Session, kind: string, data: Record<string, unknown> = {}): Promise<void> {
    const event = {
      at: new Date().toISOString(), kind, sessionId: session.id, actor: session.actor,
      data: redact(data) as Record<string, unknown>,
    };
    for (const sink of this.#sinks) await sink(event);
  }
}

function sumOf(total: TokenSplit = { input: 0, output: 0, cached: 0 }, { input, output, cached }: TokenSplit): TokenSplit {
  return { input: total.input + input, output: total.output + output, cached: total.cached + cached };
}

function approvalId(session: Session, call: ToolCall): string {
  return `${session.id}:${call.id}`;
}

function describe(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}

/** Stops waiting at the deadline or on cancel, even if the work ignores its signal. */
async function withDeadline<T>(
  ms: number, outer: AbortSignal | undefined, work: (signal: AbortSignal) => T | Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const stop = (reason: string) => controller.abort(new DeadlineExceeded(reason));
  const cancel = () => stop("cancelled while running");
  const timer = setTimeout(() => stop(`no answer after ${ms} ms`), ms);
  outer?.addEventListener("abort", cancel, { once: true });
  if (outer?.aborted) cancel();
  try {
    const stopped = new Promise<never>((_, reject) => {
      controller.signal.addEventListener("abort", () => reject(controller.signal.reason), { once: true });
    });
    controller.signal.throwIfAborted();
    return await Promise.race([Promise.resolve().then(() => work(controller.signal)), stopped]);
  } finally {
    clearTimeout(timer);
    outer?.removeEventListener("abort", cancel);
  }
}
