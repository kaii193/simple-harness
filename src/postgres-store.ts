import { type Approval, type ApprovalRequest, type ApprovalState, Conflict, digest, type Store } from "./store.ts";
import { type Inbox, type InboxMessage, inboxMessageFrom, type NewInboxMessage } from "./inbox.ts";
import { type NewTask, type Task, taskFrom, type TaskQueue } from "./tasks.ts";
import type { Args, Message, PendingApproval, Session } from "./types.ts";

export interface PostgresClient {
  query(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
}

const UNIQUE_VIOLATION = "23505";
const NOW_MS = "(extract(epoch FROM clock_timestamp()) * 1000)::bigint";
const TABLES = `
  CREATE TABLE IF NOT EXISTS harness_sessions (
    id TEXT PRIMARY KEY, version INTEGER NOT NULL, status TEXT NOT NULL, body TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS harness_messages (
    session_id TEXT NOT NULL REFERENCES harness_sessions (id) ON DELETE CASCADE, position INTEGER NOT NULL, body TEXT NOT NULL,
    PRIMARY KEY (session_id, position));
  CREATE TABLE IF NOT EXISTS harness_approvals (
    id TEXT PRIMARY KEY, session_id TEXT NOT NULL, actor TEXT NOT NULL, tool TEXT NOT NULL,
    digest TEXT NOT NULL, summary TEXT NOT NULL, state TEXT NOT NULL, expires_at BIGINT NOT NULL);
  CREATE TABLE IF NOT EXISTS harness_leases (
    session_id TEXT PRIMARY KEY, owner TEXT NOT NULL, expires_at BIGINT NOT NULL);
  CREATE TABLE IF NOT EXISTS harness_tasks (
    position BIGSERIAL PRIMARY KEY, id TEXT NOT NULL UNIQUE, session_id TEXT NOT NULL, actor TEXT NOT NULL, goal TEXT NOT NULL,
    writes BOOLEAN NOT NULL, state TEXT NOT NULL DEFAULT 'queued', attempts INTEGER NOT NULL DEFAULT 0,
    owner TEXT, expires_at BIGINT NOT NULL DEFAULT 0, approval_id TEXT, approval TEXT, accepted BOOLEAN);
  CREATE UNIQUE INDEX IF NOT EXISTS harness_tasks_one_writer ON harness_tasks (writes) WHERE writes AND state IN ('running', 'waiting');
  CREATE TABLE IF NOT EXISTS harness_inbox (
    id TEXT PRIMARY KEY, session_id TEXT NOT NULL, position INTEGER NOT NULL, sender TEXT NOT NULL, kind TEXT NOT NULL,
    body TEXT NOT NULL, UNIQUE (session_id, position));`;

export class PostgresStore implements Store, TaskQueue, Inbox {
  readonly #client: PostgresClient;

  constructor(client: PostgresClient) {
    this.#client = client;
  }

  async createTables(): Promise<void> {
    await this.#client.query(TABLES);
  }

  async load(sessionId: string): Promise<Session | null> {
    const [row] = await this.#rows(
      `SELECT version, body, (SELECT json_agg(m.body ORDER BY m.position) FROM harness_messages m WHERE m.session_id = s.id)::text AS messages
       FROM harness_sessions s WHERE id = $1`, sessionId);
    if (!row) return null;
    const bodies: string[] = row.messages ? JSON.parse(String(row.messages)) : [];
    return { ...JSON.parse(String(row.body)), messages: bodies.map((body) => JSON.parse(body) as Message), version: Number(row.version) };
  }

  async save(session: Session): Promise<void> {
    const { messages, ...rest } = session;
    const [found] = await this.#rows("SELECT count(*) AS stored FROM harness_messages WHERE session_id = $1", session.id);
    const stored = Number(found?.stored);
    const added = messages.slice(stored).map((message) => JSON.stringify(message));
    const move = session.version === 0
      ? "INSERT INTO harness_sessions VALUES ($1, 1 + $2::int, $3, $4) ON CONFLICT DO NOTHING RETURNING id"
      : "UPDATE harness_sessions SET version = version + 1, status = $3, body = $4 WHERE id = $1 AND version = $2::int RETURNING id";
    const [moved] = await this.#rows(
      `WITH moved AS (${move}), added AS (
         INSERT INTO harness_messages
         SELECT moved.id, $5::int + new.at - 1, new.body FROM moved, unnest($6::text[]) WITH ORDINALITY AS new (body, at))
       SELECT id FROM moved`,
      session.id, session.version, session.status, JSON.stringify(rest), stored, added);
    if (!moved) throw new Conflict(`session ${session.id} was changed by another process`);
    session.version += 1;
  }

  async requestApproval({ id, sessionId, actor, tool, args, summary, ttlMs }: ApprovalRequest): Promise<void> {
    await this.#rows(
      `INSERT INTO harness_approvals VALUES ($1, $2, $3, $4, $5, $6, 'pending', ${NOW_MS} + $7::bigint) ON CONFLICT DO NOTHING`,
      id, sessionId, actor, tool, digest(tool, args), withoutNulls(summary), ttlMs);
  }

  async approval(id: string): Promise<Approval | null> {
    const [row] = await this.#rows(`SELECT *, expires_at <= ${NOW_MS} AS is_over FROM harness_approvals WHERE id = $1`, id);
    if (!row) return null;
    const state = String(row.state) as ApprovalState;
    const isOpen = state === "pending" || state === "approved";
    return {
      id, sessionId: String(row.session_id), actor: String(row.actor), tool: String(row.tool), summary: String(row.summary),
      expiresAt: Number(row.expires_at), state: isOpen && row.is_over ? "expired" : state,
    };
  }

  async decideApproval(id: string, actor: string, accept: boolean): Promise<boolean> {
    return this.#changed(
      `UPDATE harness_approvals SET state = $3
       WHERE id = $1 AND actor = $2 AND state = ANY ($4::text[]) AND expires_at > ${NOW_MS} RETURNING id`,
      id, actor, accept ? "approved" : "rejected", accept ? ["pending"] : ["pending", "approved"]);
  }

  async useApproval(id: string, actor: string, tool: string, args: Args): Promise<boolean> {
    return this.#changed(
      `UPDATE harness_approvals SET state = 'used'
       WHERE id = $1 AND actor = $2 AND digest = $3 AND state = 'approved' AND expires_at > ${NOW_MS} RETURNING id`,
      id, actor, digest(tool, args));
  }

  async acquireLease(sessionId: string, owner: string, ttlMs: number): Promise<boolean> {
    return this.#changed(
      `INSERT INTO harness_leases AS held VALUES ($1, $2, ${NOW_MS} + $3::bigint)
       ON CONFLICT (session_id) DO UPDATE SET owner = excluded.owner, expires_at = excluded.expires_at
       WHERE held.owner = excluded.owner OR held.expires_at <= ${NOW_MS} RETURNING session_id`,
      sessionId, owner, ttlMs);
  }

  async releaseLease(sessionId: string, owner: string): Promise<void> {
    await this.#rows("DELETE FROM harness_leases WHERE session_id = $1 AND owner = $2", sessionId, owner);
  }

  async addTask({ id, sessionId, actor, goal, writes }: NewTask): Promise<void> {
    await this.#rows(
      "INSERT INTO harness_tasks (id, session_id, actor, goal, writes) VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING",
      id, sessionId, actor, withoutNulls(goal), writes);
  }

  async claimTask(owner: string, ttlMs: number): Promise<Task | null> {
    try {
      const [row] = await this.#rows(
        `UPDATE harness_tasks SET attempts = attempts + (state = 'running')::int, state = 'running', owner = $1, expires_at = ${NOW_MS} + $2::bigint
         WHERE id = (
           SELECT id FROM harness_tasks AS next
           WHERE (state = 'queued' OR (state IN ('running', 'waiting') AND expires_at <= ${NOW_MS}))
             AND (NOT writes OR NOT EXISTS (
               SELECT 1 FROM harness_tasks AS other WHERE other.writes AND other.id <> next.id AND other.state IN ('running', 'waiting')))
           ORDER BY position LIMIT 1 FOR UPDATE SKIP LOCKED)
         RETURNING *`, owner, ttlMs);
      return row ? taskFrom(row) : null;
    } catch (error) {
      if (isUniqueViolation(error)) return null;
      throw error;
    }
  }

  async renewTask(id: string, owner: string, ttlMs: number): Promise<boolean> {
    return this.#changed(
      `UPDATE harness_tasks SET expires_at = ${NOW_MS} + $3::bigint WHERE id = $1 AND owner = $2 AND state = 'running' RETURNING id`, id, owner, ttlMs);
  }

  async pauseTask(id: string, owner: string, approval: PendingApproval): Promise<boolean> {
    return this.#changed(
      `UPDATE harness_tasks SET state = 'waiting', owner = NULL, expires_at = $3::bigint, approval_id = $4, approval = $5, accepted = NULL
       WHERE id = $1 AND owner = $2 AND state = 'running' RETURNING id`,
      id, owner, approval.expiresAt, approval.id, JSON.stringify(approval));
  }

  async releaseTask(id: string, owner: string): Promise<boolean> {
    return this.#changed("UPDATE harness_tasks SET state = 'queued', owner = NULL WHERE id = $1 AND owner = $2 AND state = 'running' RETURNING id", id, owner);
  }

  async closeTask(id: string, owner: string): Promise<boolean> {
    return this.#changed("UPDATE harness_tasks SET state = 'closed', owner = NULL WHERE id = $1 AND owner = $2 AND state = 'running' RETURNING id", id, owner);
  }

  async decideTask(approvalId: string, actor: string, accept: boolean): Promise<boolean> {
    return this.#changed(
      `UPDATE harness_tasks SET accepted = $3, expires_at = 0
       WHERE approval_id = $1 AND actor = $2 AND state = 'waiting' AND accepted IS NULL AND expires_at > ${NOW_MS} RETURNING id`,
      approvalId, actor, accept);
  }

  async tasksOf(sessionId: string): Promise<Task[]> {
    return (await this.#rows("SELECT * FROM harness_tasks WHERE session_id = $1 ORDER BY position", sessionId)).map(taskFrom);
  }

  async waitingTasks(actor: string): Promise<Task[]> {
    const rows = await this.#rows(
      `SELECT * FROM harness_tasks WHERE actor = $1 AND state = 'waiting' AND accepted IS NULL AND expires_at > ${NOW_MS} ORDER BY position`, actor);
    return rows.map(taskFrom);
  }

  async post({ id, sessionId, from, kind, text }: NewInboxMessage): Promise<void> {
    for (;;) {
      const isAdded = await this.#changed(
        `INSERT INTO harness_inbox
         SELECT $1, $2, coalesce(max(position), 0) + 1, $3, $4, $5 FROM harness_inbox WHERE session_id = $2
         ON CONFLICT DO NOTHING RETURNING id`,
        id, sessionId, from, kind, withoutNulls(text));
      if (isAdded || (await this.#rows("SELECT id FROM harness_inbox WHERE id = $1", id)).length) return;
    }
  }

  async messagesAfter(sessionId: string, position: number): Promise<InboxMessage[]> {
    const rows = await this.#rows("SELECT * FROM harness_inbox WHERE session_id = $1 AND position > $2 ORDER BY position", sessionId, position);
    return rows.map(inboxMessageFrom);
  }

  async #changed(sql: string, ...values: unknown[]): Promise<boolean> {
    return (await this.#rows(sql, ...values)).length === 1;
  }

  async #rows(sql: string, ...values: unknown[]): Promise<Record<string, unknown>[]> {
    return (await this.#client.query(sql, values)).rows;
  }
}

function isUniqueViolation(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === UNIQUE_VIOLATION;
}

function withoutNulls(text: string): string {
  return text.replaceAll("\0", "");
}
