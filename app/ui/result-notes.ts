import type { Tool } from "../../src/index.ts";
import type { Text } from "../text/en.ts";

export function withResultNotes(tools: readonly Tool[], text: Text["notes"], show: (note: string | null) => void): Tool[] {
  return tools.map((tool) => ({
    ...tool,
    async run(args, context) {
      const result: unknown = await tool.run(args, context);
      show(noteOf(tool.name, result, args, text));
      return result;
    },
  }));
}

function noteOf(tool: string, result: unknown, args: { content?: unknown }, text: Text["notes"]): string | null {
  if (tool === "read_file" && typeof result === "string") return text.linesRead(countLines(result));
  if (tool === "write_file" && typeof args.content === "string") return text.linesWritten(countLines(args.content));
  if (tool === "web_search" && Array.isArray(result)) return text.results(result.length);
  if (typeof result !== "object" || result === null) return null;
  if ("added" in result && "removed" in result) return text.linesChanged(Number(result.added), Number(result.removed));
  if ("chats" in result && Array.isArray(result.chats)) return text.chats(result.chats.length);
  if ("files" in result && Array.isArray(result.files)) return text.files(result.files.length);
  if ("text" in result && typeof result.text === "string") return text.charactersRead(result.text.length);
  return null;
}

function countLines(text: string): number {
  return text ? text.replace(/\n$/, "").split("\n").length : 0;
}
