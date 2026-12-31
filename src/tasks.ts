import type { PersonDecision } from "./tools.ts";
import type { PendingApproval } from "./types.ts";

export type TaskState = "queued" | "running" | "waiting" | "closed";

export interface NewTask {
  id: string;
  sessionId: string;
  actor: string;
  goal: string;
  writes: boolean;
}

export interface Task extends NewTask {
  state: TaskState;
  attempts: number;
  approval: PendingApproval | null;
  decision: PersonDecision | null;
}

export interface TaskQueue {
  addTask(task: NewTask): Promise<void>;
  claimTask(owner: string, ttlMs: number): Promise<Task | null>;
  renewTask(id: string, owner: string, ttlMs: number): Promise<boolean>;
  pauseTask(id: string, owner: string, approval: PendingApproval): Promise<boolean>;
  releaseTask(id: string, owner: string): Promise<boolean>;
  closeTask(id: string, owner: string): Promise<boolean>;
  decideTask(approvalId: string, actor: string, accept: boolean): Promise<boolean>;
  tasksOf(sessionId: string): Promise<Task[]>;
  waitingTasks(actor: string): Promise<Task[]>;
}

export function taskFrom(row: Record<string, unknown>): Task {
  const approval = row.approval ? JSON.parse(String(row.approval)) as PendingApproval : null;
  const isDecided = approval !== null && row.accepted !== null;
  return {
    id: String(row.id), sessionId: String(row.session_id), actor: String(row.actor), goal: String(row.goal), writes: Boolean(row.writes),
    state: String(row.state) as TaskState, attempts: Number(row.attempts), approval,
    decision: isDecided ? { approval: approval.id, accept: Boolean(row.accepted) } : null,
  };
}
