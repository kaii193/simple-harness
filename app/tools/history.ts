import { defineTool, object, Risk, type Tool } from "../../src/index.ts";
import type { PastChat } from "../history/chats.ts";
import type { Text } from "../text/en.ts";

const MAX_CHATS = 8;
const MAX_QUESTIONS = 10;
const MAX_QUESTION_CHARS = 200;
const MAX_ANSWER_CHARS = 600;

export function historyTools(load: () => Promise<PastChat[]>, { locale }: Text): Tool[] {
  return [
    defineTool({
      name: "recent_chats",
      description: "What the user asked in earlier chats, newest first. Use it when they ask about last time or an earlier conversation.",
      parameters: object({}),
      risk: Risk.Read,
      async run(_args, { sessionId }) {
        const chats = (await load()).filter((chat) => chat.sessionId !== sessionId).slice(0, MAX_CHATS);
        return {
          chats: chats.map(({ lastUsed, questions, lastAnswer }) => ({
            lastUsed: lastUsed?.toLocaleString(locale) ?? "unknown",
            questions: questions.slice(-MAX_QUESTIONS).map((question) => question.slice(0, MAX_QUESTION_CHARS)),
            lastAnswer: lastAnswer.slice(0, MAX_ANSWER_CHARS),
          })),
        };
      },
    }),
  ];
}
