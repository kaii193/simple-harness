import type { Harness, RunOptions } from "./harness.ts";
import type { PersonDecision } from "./tools.ts";
import type { Receipt, RunResult } from "./types.ts";

export interface HelperTask {
  sessionId: string;
  goal: string;
  decision: PersonDecision | null;
}

export interface HelperReport {
  answer: string;
  complete: boolean;
  problem?: string;
  receipts?: Omit<Receipt, "callId">[];
}

export async function startedOrContinued(helper: Harness, { sessionId, goal, decision }: HelperTask, options: RunOptions): Promise<RunResult> {
  if (!(await helper.store.load(sessionId))) return helper.run(goal, { ...options, sessionId });
  const result = await helper.resume(sessionId, options);
  if (!decision || result.approval?.id !== decision.approval) return result;
  return helper.answer(sessionId, decision.approval, decision.accept, options);
}

export function reportOf({ status, text, error, receipts }: Pick<RunResult, "status" | "text" | "error" | "receipts">): HelperReport {
  return {
    answer: text,
    complete: status === "done",
    ...(status !== "done" && { problem: error ?? status }),
    ...(receipts.length && { receipts: receipts.map(({ tool, outcome, result }) => ({ tool, outcome, result })) }),
  };
}
