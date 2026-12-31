import { createHash } from "node:crypto";
import { hostname } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { type Inbox, type InboxMessage, inboxMessageFrom, type NewInboxMessage } from "./inbox.ts";
import { type NewTask, type Task, taskFrom, type TaskQueue } from "./tasks.ts";
import type { Args, Message, PendingApproval, Session, Status } from "./types.ts";

/** Another process moved this session first. Stop; run nothing. */
export class Conflict extends Error {}

export type ApprovalState = "pending" | "approved" | "rejected" | "used" | "expired";

export interface Approval {
  id: string;
  sessionId: string;
  actor: string;
  tool: string;
  summary: string;
  state: ApprovalState;
  expiresAt: number;
}

export interface ApprovalRequest {
  id: string;
  sessionId: string;
  actor: string;
  tool: string;
  args: Args;
  summary: string;
  ttlMs: number;
}

/** Implement this on Postgres to run on several machines. */
export interface Store {
  load(sessionId: string): Promise<Session | null>;
  /** Must throw Conflict unless the stored version equals session.version, then raise both by one. */
  save(session: Session): Promise<void>;
  requestApproval(request: ApprovalRequest): Promise<void>;
  approval(id: string): Promise<Approval | null>;
  /** Only the same actor, only before it expires. A yes needs a pending approval; a no also withdraws an unused yes. */
  decideApproval(id: string, actor: string, accept: boolean): Promise<boolean>;
  /** Atomic and single use: true at most once, and only for exactly these arguments. */
  useApproval(id: string, actor: string, tool: string, args: Args): Promise<boolean>;
  acquireLease(sessionId: string, owner: string, ttlMs: number): Promise<boolean>;
  releaseLease(sessionId: string, owner: string): Promise<void>;
}

export function digest(tool: string, args: Args): string {
  return createHash("sha256").update(canonical([tool, args])).digest("hex");
}

/** JSON with sorted keys, so equal arguments always give equal text. */
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    const entries = Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

export class SqliteStore implements Store, TaskQueue, Inbox {
  readonly #db: DatabaseSync;
  readonly #now: () => number;

  constructor(path = ":memory:", now: () => number = Date.now) {
    this.#db = new DatabaseSync(path, { timeout: 10_000 });
    this.#now = now;
    this.#db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY, version INTEGER NOT NULL, status TEXT NOT NULL, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS messages (
        session_id TEXT NOT NULL, position INTEGER NOT NULL, body TEXT NOT NULL, PRIMARY KEY (session_id, position));
      CREATE TABLE IF NOT EXISTS approvals (
        id TEXT PRIMARY KEY, session_id TEXT NOT NULL, actor TEXT NOT NULL, tool TEXT NOT NULL,
        digest TEXT NOT NULL, summary TEXT NOT NULL, state TEXT NOT NULL, expires_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS leases (
        session_id TEXT PRIMARY KEY, owner TEXT NOT NULL, host TEXT NOT NULL, pid INTEGER NOT NULL,
        expires_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS tasks (
        position INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, session_id TEXT NOT NULL, actor TEXT NOT NULL,
        goal TEXT NOT NULL, writes INTEGER NOT NULL, state TEXT NOT NULL DEFAULT 'queued', attempts INTEGER NOT NULL DEFAULT 0,
        owner TEXT, expires_at INTEGER NOT NULL DEFAULT 0, approval_id TEXT, approval TEXT, accepted INTEGER);
      CREATE TABLE IF NOT EXISTS inbox (
        id TEXT PRIMARY KEY, session_id TEXT NOT NULL, position INTEGER NOT NULL, sender TEXT NOT NULL, kind TEXT NOT NULL,
        body TEXT NOT NULL, UNIQUE (session_id, position));
    `);
  }

  async load(sessionId: string): Promise<Session | null> {
    return this.#together("BEGIN", () => {
      const row = this.#db.prepare("SELECT version, body FROM sessions WHERE id = ?").get(sessionId);
      if (!row) return null;
      const messages = this.#db.prepare("SELECT body FROM messages WHERE session_id = ? ORDER BY position").all(sessionId)
        .map(({ body }) => JSON.parse(String(body)) as Message);
      return { messages, ...JSON.parse(String(row.body)), version: Number(row.version) } as Session;
    });
  }

  async save(session: Session): Promise<void> {
    const { messages, ...rest } = session;
    const body = JSON.stringify(rest);
    this.#together("BEGIN IMMEDIATE", () => {
      const { changes } = session.version === 0
        ? this.#db.prepare("INSERT OR IGNORE INTO sessions VALUES (?, 1, ?, ?)").run(session.id, session.status, body)
        : this.#db.prepare("UPDATE sessions SET version = version + 1, status = ?, body = ? WHERE id = ? AND version = ?")
          .run(session.status, body, session.id, session.version);
      if (Number(changes) !== 1) throw new Conflict(`session ${session.id} was changed by another process`);
      const stored = Number(this.#db.prepare("SELECT count(*) AS stored FROM messages WHERE session_id = ?").get(session.id)?.stored);
      const add = this.#db.prepare("INSERT INTO messages VALUES (?, ?, ?)");
      messages.slice(stored).forEach((message, index) => add.run(session.id, stored + index, JSON.stringify(message)));
    });
    session.version += 1;
  }

  #together<T>(begin: "BEGIN" | "BEGIN IMMEDIATE", work: () => T): T {
    this.#db.exec(begin);
    try {
      const result = work();
      this.#db.exec("COMMIT");
      return result;
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  async requestApproval(request: ApprovalRequest): Promise<void> {
    this.#db.prepare("INSERT OR IGNORE INTO approvals VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)").run(
      request.id, request.sessionId, request.actor, request.tool, digest(request.tool, request.args),
      request.summary, this.#now() + request.ttlMs);
  }

  async approval(id: string): Promise<Approval | null> {
    const row = this.#db.prepare("SELECT * FROM approvals WHERE id = ?").get(id);
    if (!row) return null;
    const state = String(row.state) as ApprovalState;
    const expiresAt = Number(row.expires_at);
    const open = state === "pending" || state === "approved";
    return {
      id, sessionId: String(row.session_id), actor: String(row.actor), tool: String(row.tool),
      summary: String(row.summary), expiresAt, state: open && expiresAt <= this.#now() ? "expired" : state,
    };
  }

  async decideApproval(id: string, actor: string, accept: boolean): Promise<boolean> {
    if (accept) {
      return this.#changed(
        "UPDATE approvals SET state = 'approved' WHERE id = ? AND actor = ? AND state = 'pending' AND expires_at > ?",
        id, actor, this.#now());
    }
    return this.#changed(
      `UPDATE approvals SET state = 'rejected'
       WHERE id = ? AND actor = ? AND state IN ('pending', 'approved') AND expires_at > ?`,
      id, actor, this.#now());
  }

  async useApproval(id: string, actor: string, tool: string, args: Args): Promise<boolean> {
    return this.#changed(
      `UPDATE approvals SET state = 'used'
       WHERE id = ? AND actor = ? AND digest = ? AND state = 'approved' AND expires_at > ?`,
      id, actor, digest(tool, args), this.#now());
  }

  async acquireLease(sessionId: string, owner: string, ttlMs: number): Promise<boolean> {
    const now = this.#now();
    return this.#changed(
      `INSERT INTO leases VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (session_id) DO UPDATE
       SET owner = excluded.owner, host = excluded.host, pid = excluded.pid, expires_at = excluded.expires_at
       WHERE leases.owner IN (excluded.owner, ?) OR leases.expires_at <= ?`,
      sessionId, owner, hostname(), process.pid, now + ttlMs, this.#deadOwner(sessionId) ?? owner, now);
  }

  async releaseLease(sessionId: string, owner: string): Promise<void> {
    this.#db.prepare("DELETE FROM leases WHERE session_id = ? AND owner = ?").run(sessionId, owner);
  }

  async addTask({ id, sessionId, actor, goal, writes }: NewTask): Promise<void> {
    this.#db.prepare("INSERT OR IGNORE INTO tasks (id, session_id, actor, goal, writes) VALUES (?, ?, ?, ?, ?)")
      .run(id, sessionId, actor, goal, Number(writes));
  }

  async claimTask(owner: string, ttlMs: number): Promise<Task | null> {
    const now = this.#now();
    const row = this.#db.prepare(
      `UPDATE tasks SET attempts = attempts + (state = 'running'), state = 'running', owner = ?, expires_at = ?
       WHERE id = (
         SELECT id FROM tasks AS next
         WHERE (state = 'queued' OR (state IN ('running', 'waiting') AND expires_at <= ?))
           AND (NOT writes OR NOT EXISTS (
             SELECT 1 FROM tasks AS other WHERE other.writes AND other.id <> next.id AND other.state IN ('running', 'waiting')))
         ORDER BY position LIMIT 1)
       RETURNING *`).get(owner, now + ttlMs, now);
    return row ? taskFrom(row) : null;
  }

  async renewTask(id: string, owner: string, ttlMs: number): Promise<boolean> {
    return this.#changed("UPDATE tasks SET expires_at = ? WHERE id = ? AND owner = ? AND state = 'running'", this.#now() + ttlMs, id, owner);
  }

  async pauseTask(id: string, owner: string, approval: PendingApproval): Promise<boolean> {
    return this.#changed(
      `UPDATE tasks SET state = 'waiting', owner = NULL, expires_at = ?, approval_id = ?, approval = ?, accepted = NULL
       WHERE id = ? AND owner = ? AND state = 'running'`,
      approval.expiresAt, approval.id, JSON.stringify(approval), id, owner);
  }

  async releaseTask(id: string, owner: string): Promise<boolean> {
    return this.#changed("UPDATE tasks SET state = 'queued', owner = NULL WHERE id = ? AND owner = ? AND state = 'running'", id, owner);
  }

  async closeTask(id: string, owner: string): Promise<boolean> {
    return this.#changed("UPDATE tasks SET state = 'closed', owner = NULL WHERE id = ? AND owner = ? AND state = 'running'", id, owner);
  }

  async decideTask(approvalId: string, actor: string, accept: boolean): Promise<boolean> {
    return this.#changed(
      `UPDATE tasks SET accepted = ?, expires_at = 0
       WHERE approval_id = ? AND actor = ? AND state = 'waiting' AND accepted IS NULL AND expires_at > ?`,
      Number(accept), approvalId, actor, this.#now());
  }

  async tasksOf(sessionId: string): Promise<Task[]> {
    return this.#db.prepare("SELECT * FROM tasks WHERE session_id = ? ORDER BY position").all(sessionId).map(taskFrom);
  }

  async waitingTasks(actor: string): Promise<Task[]> {
    return this.#db.prepare("SELECT * FROM tasks WHERE actor = ? AND state = 'waiting' AND accepted IS NULL AND expires_at > ? ORDER BY position")
      .all(actor, this.#now()).map(taskFrom);
  }

  async post({ id, sessionId, from, kind, text }: NewInboxMessage): Promise<void> {
    this.#db.prepare(
      `INSERT OR IGNORE INTO inbox
       SELECT ?, ?, coalesce(max(position), 0) + 1, ?, ?, ? FROM inbox WHERE session_id = ?`).run(id, sessionId, from, kind, text, sessionId);
  }

  async messagesAfter(sessionId: string, position: number): Promise<InboxMessage[]> {
    return this.#db.prepare("SELECT * FROM inbox WHERE session_id = ? AND position > ? ORDER BY position").all(sessionId, position)
      .map(inboxMessageFrom);
  }

  /** For dashboards and for finding runs to resume after a restart. */
  async list(status: Status): Promise<string[]> {
    return this.#db.prepare("SELECT id FROM sessions WHERE status = ? ORDER BY rowid").all(status)
      .map((row) => String(row.id));
  }

  close(): void {
    this.#db.close();
  }

  #deadOwner(sessionId: string): string | null {
    const lease = this.#db.prepare("SELECT owner, host, pid FROM leases WHERE session_id = ?").get(sessionId);
    const isDead = lease && lease.host === hostname() && !isProcessAlive(Number(lease.pid));
    return isDead ? String(lease.owner) : null;
  }

  #changed(sql: string, ...values: (string | number)[]): boolean {
    return Number(this.#db.prepare(sql).run(...values).changes) === 1;
  }
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}
