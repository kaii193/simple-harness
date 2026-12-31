import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { DEFAULT_LIMITS, Harness, type HarnessOptions, type Limits } from "./harness.ts";
import { type HelperReport, reportOf, startedOrContinued } from "./helper-session.ts";
import type { Inbox } from "./inbox.ts";
import { object } from "./schema.ts";
import type { Store } from "./store.ts";
import type { Task, TaskQueue } from "./tasks.ts";
import { defineTool, type Tool, ToolError } from "./tools.ts";
import { type PendingApproval, Risk } from "./types.ts";

export interface BackgroundHelpersOptions extends Pick<HarnessOptions, "model" | "system" | "policy" | "verifier" | "sinks" | "context"> {
  store: Store & TaskQueue & Inbox;
  tools: Iterable<Tool>;
  limits?: Partial<Limits>;
  maxRunning?: number;
  maxTasksPerSession?: number;
  pollMs?: number;
  secrets?: (actor: string) => Record<string, string> | Promise<Record<string, string>>;
}

const DEFAULT_MAX_RUNNING = 3;
const DEFAULT_MAX_TASKS = 20;
const DEFAULT_POLL_MS = 500;
const MAX_ATTEMPTS = 3;
const RENEWALS_PER_LEASE = 3;
const MAX_GOAL_CHARS = 4_000;
const MAX_NOTE_CHARS = 2_000;
const MAX_WAIT_MS = 240_000;
const WAIT_GRACE_MS = 10_000;

const noteText = { type: "string", minLength: 1, maxLength: MAX_NOTE_CHARS } as const;

export class BackgroundHelpers {
  readonly tools: Tool[];
  readonly #options: BackgroundHelpersOptions;
  readonly #helperTools: Tool[];
  readonly #limits: Limits;
  readonly #pollMs: number;
  readonly #running = new Set<Promise<void>>();
  #stopping: AbortController | null = null;
  #polling: Promise<void> = Promise.resolve();

  constructor(options: BackgroundHelpersOptions) {
    this.#options = options;
    this.#helperTools = [...options.tools];
    this.#limits = { ...DEFAULT_LIMITS, ...options.limits };
    this.#pollMs = options.pollMs ?? DEFAULT_POLL_MS;
    this.tools = [this.#startTask(), this.#tellTask(), this.#waitForTasks()];
  }

  start(): void {
    if (this.#stopping) return;
    this.#stopping = new AbortController();
    this.#polling = this.#poll(this.#stopping.signal);
  }

  async stop(): Promise<void> {
    this.#stopping?.abort();
    await this.#polling;
    await Promise.all(this.#running);
    this.#stopping = null;
  }

  async approvals(actor: string): Promise<PendingApproval[]> {
    const waiting = await this.#options.store.waitingTasks(actor);
    return waiting.flatMap(({ approval }) => approval ?? []);
  }

  async answer(approvalId: string, accept: boolean, actor: string): Promise<boolean> {
    return this.#options.store.decideTask(approvalId, actor, accept);
  }

  async #poll(stopping: AbortSignal): Promise<void> {
    while (!stopping.aborted) {
      await this.#fill(stopping);
      await sleep(this.#pollMs, undefined, { signal: stopping, ref: false }).catch(() => {});
    }
  }

  async #fill(stopping: AbortSignal): Promise<void> {
    const { store, maxRunning = DEFAULT_MAX_RUNNING } = this.#options;
    try {
      while (this.#running.size < maxRunning && !stopping.aborted) {
        const owner = randomUUID();
        const task = await store.claimTask(owner, this.#limits.leaseMs);
        if (!task) return;
        const work = this.#work(task, owner, stopping).finally(() => this.#running.delete(work));
        this.#running.add(work);
      }
    } catch (error) {
      await this.#emitProblem("", "", error);
    }
  }

  async #work(task: Task, owner: string, stopping: AbortSignal): Promise<void> {
    const { store } = this.#options;
    const lost = new AbortController();
    const renewal = setInterval(() => {
      store.renewTask(task.id, owner, this.#limits.leaseMs).then((isHeld) => isHeld || lost.abort(), () => lost.abort());
    }, this.#limits.leaseMs / RENEWALS_PER_LEASE);
    try {
      if (task.attempts >= MAX_ATTEMPTS) return await this.#giveUp(task, owner);
      const signal = AbortSignal.any([stopping, lost.signal]);
      const secrets = await this.#options.secrets?.(task.actor) ?? {};
      const result = await startedOrContinued(
        this.#helperFor(task), { sessionId: task.id, goal: task.goal, decision: task.decision }, { actor: task.actor, secrets, signal });
      if (result.status === "cancelled") await store.releaseTask(task.id, owner);
      else if (result.approval) await store.pauseTask(task.id, owner, result.approval);
      else await this.#close(task, owner, reportOf(result));
    } catch (error) {
      await this.#emitProblem(task.id, task.actor, error);
    } finally {
      clearInterval(renewal);
    }
  }

  async #giveUp(task: Task, owner: string): Promise<void> {
    const saved = await this.#options.store.load(task.id);
    const problem = `the helper stopped unexpectedly ${task.attempts} times`;
    await this.#close(task, owner, reportOf({ status: "error", text: "", error: problem, receipts: saved?.receipts ?? [] }));
  }

  async #close(task: Task, owner: string, report: HelperReport): Promise<void> {
    const { store } = this.#options;
    const text = shortened(JSON.stringify(report), this.#limits.maxToolChars);
    await store.post({ id: `${task.id}:result`, sessionId: task.sessionId, from: task.id, kind: "result", text });
    await store.closeTask(task.id, owner);
  }

  #helperFor(task: Task): Harness {
    const { tools: _tools, limits, secrets: _secrets, maxRunning: _maxRunning, maxTasksPerSession: _maxTasks, pollMs: _pollMs, ...options } = this.#options;
    const allowed = task.writes ? this.#helperTools : this.#helperTools.filter(({ risk, delegates }) => risk === Risk.Read && !delegates);
    return new Harness({ ...options, ...(limits && { limits }), inbox: options.store, tools: [...allowed, this.#tellMain(task)] });
  }

  #startTask(): Tool {
    const { store, maxTasksPerSession = DEFAULT_MAX_TASKS } = this.#options;
    return defineTool({
      name: "start_task",
      description: "Give a task to a helper that works in the background, and go on at once. Its result comes to your inbox later. Only one task with may_change runs at a time; the others run together.",
      parameters: object({
        goal: { type: "string", minLength: 1, maxLength: MAX_GOAL_CHARS, description: "Everything the helper needs to know; it cannot see this conversation." },
        may_change: { type: "boolean", description: "True only if the helper must change something. Otherwise it gets reading tools only." },
      }, ["goal", "may_change"]),
      risk: Risk.Read,
      async run({ goal, may_change }, { actor, sessionId, idempotencyKey: id }) {
        const tasks = await store.tasksOf(sessionId);
        const isNew = !tasks.some((task) => task.id === id);
        if (isNew && tasks.length >= maxTasksPerSession) throw new ToolError(`this conversation already used its ${maxTasksPerSession} tasks; do the rest yourself`);
        await store.addTask({ id, sessionId, actor, goal, writes: may_change });
        return { task_id: id };
      },
    });
  }

  #tellTask(): Tool {
    const { store } = this.#options;
    return defineTool({
      name: "tell_task",
      description: "Send more information to a background task that is still open. The helper reads it at its next step.",
      parameters: object({ task_id: { type: "string" }, text: noteText }, ["task_id", "text"]),
      risk: Risk.Read,
      async run({ task_id, text }, { sessionId, idempotencyKey: id }) {
        const task = (await store.tasksOf(sessionId)).find((candidate) => candidate.id === task_id);
        if (!task) throw new ToolError("this conversation has no such task");
        if (task.state === "closed") throw new ToolError("this task is already finished");
        await store.post({ id, sessionId: task.id, from: "main agent", kind: "guidance", text });
        return { sent: true };
      },
    });
  }

  #tellMain(task: Task): Tool {
    const { store } = this.#options;
    return defineTool({
      name: "tell_main",
      description: "Send progress or a question to the main agent, and go on. An answer may reach your inbox at a later step; do not wait for it.",
      parameters: object({ text: noteText }, ["text"]),
      risk: Risk.Read,
      async run({ text }, { idempotencyKey: id }) {
        await store.post({ id, sessionId: task.sessionId, from: task.id, kind: "note", text });
        return { sent: true };
      },
    });
  }

  #waitForTasks(): Tool {
    const { store } = this.#options;
    return defineTool({
      name: "wait_for_tasks",
      description: "Wait until a background task sends something. Use it only when you have nothing else to do. New messages follow this result.",
      parameters: object({}),
      risk: Risk.Read,
      timeoutMs: MAX_WAIT_MS + WAIT_GRACE_MS,
      run: async (_args, { sessionId, signal }) => {
        const read = (await store.load(sessionId))?.inboxRead ?? 0;
        const deadline = performance.now() + MAX_WAIT_MS;
        for (;;) {
          await sleep(this.#pollMs, undefined, { signal });
          const open = (await store.tasksOf(sessionId)).filter(({ state }) => state !== "closed");
          const waiting = open.filter(({ state, decision }) => state === "waiting" && !decision).length;
          const hasNews = (await store.messagesAfter(sessionId, read)).length > 0;
          if (hasNews || open.length === waiting || performance.now() >= deadline) {
            return { new_messages: hasNews, open_tasks: open.length, waiting_for_the_person: waiting };
          }
        }
      },
    });
  }

  async #emitProblem(sessionId: string, actor: string, error: unknown): Promise<void> {
    const reason = error instanceof Error ? error.name : "error";
    const event = { at: new Date().toISOString(), kind: "background_failed", sessionId, actor, data: { reason } };
    for (const sink of this.#options.sinks ?? []) await Promise.resolve(sink(event)).catch(() => {});
  }
}

function shortened(text: string, maxChars: number): string {
  return text.length <= maxChars ? text : `${text.slice(0, maxChars)}... [cut, ${text.length} characters in total]`;
}
