import { existsSync, readFileSync } from "node:fs";
import type { Message, SqliteStore, Status } from "../../src/index.ts";

const MAX_LISTED_CHATS = 20;
const STATUSES: Status[] = ["running", "waiting", "done", "unverified", "stuck", "budget", "cancelled", "error"];

export interface PastChat {
  sessionId: string;
  title: string;
  questions: number;
  lastUsed: Date | null;
  lastQuestion: string;
  lastAnswer: string;
}

export async function pastChats(store: SqliteStore, logPath: string, actor: string): Promise<PastChat[]> {
  const ids = (await Promise.all(STATUSES.map((status) => store.list(status)))).flat();
  const times = lastUsedTimes(logPath);
  const newestFirst = ids.sort((a, b) => (times.get(b) ?? 0) - (times.get(a) ?? 0)).slice(0, MAX_LISTED_CHATS);
  const sessions = await Promise.all(newestFirst.map((id) => store.load(id)));
  return sessions.flatMap((session) => {
    if (!session || session.actor !== actor) return [];
    const questions = session.messages.filter(({ role }) => role === "user").map(({ content }) => content);
    const time = times.get(session.id);
    return [{
      sessionId: session.id,
      title: questions[0]?.trim().split("\n")[0] ?? "",
      questions: questions.length,
      lastUsed: time ? new Date(time) : null,
      lastQuestion: questions.at(-1) ?? "",
      lastAnswer: lastAnswerIn(session.messages),
    }];
  });
}

function lastAnswerIn(messages: readonly Message[]): string {
  const lastQuestionAt = messages.findLastIndex(({ role }) => role === "user");
  return messages.slice(lastQuestionAt).findLast(({ role, content }) => role === "assistant" && content)?.content ?? "";
}

function lastUsedTimes(logPath: string): Map<string, number> {
  const times = new Map<string, number>();
  if (!existsSync(logPath)) return times;
  for (const line of readFileSync(logPath, "utf8").split("\n")) {
    const event = parsed(line);
    if (event) times.set(event.sessionId, Date.parse(event.at));
  }
  return times;
}

function parsed(line: string): { sessionId: string; at: string } | null {
  try {
    const event: unknown = JSON.parse(line);
    if (typeof event !== "object" || event === null || !("sessionId" in event) || !("at" in event)) return null;
    return { sessionId: String(event.sessionId), at: String(event.at) };
  } catch {
    return null;
  }
}
