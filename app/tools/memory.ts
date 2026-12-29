import { defineTool, object, Risk, type Tool, ToolError } from "../../src/index.ts";
import type { MemoryFile } from "../memory/memory-file.ts";
import type { Text } from "../text/en.ts";
import { printableLine } from "./printable.ts";

const MAX_NOTE_CHARS = 500;
const note = { type: "string", minLength: 1, maxLength: MAX_NOTE_CHARS } as const;

export const ALWAYS_ASK: ReadonlySet<string> = new Set(["remember", "forget"]);

export function memoryTools(memory: MemoryFile, learned: MemoryFile, { approvals: text }: Text): Tool[] {
  return [
    defineTool({
      name: "remember",
      description: "Save one short note that every later chat will see. Only when the user asks for it. Never passwords or keys.",
      parameters: object({ note }, ["note"]),
      risk: Risk.Sensitive,
      summary: (args) => text.remember(oneLine(args.note)),
      run(args) {
        const saved = oneLine(args.note);
        if (!saved) throw new ToolError("the note is empty");
        memory.add(saved);
        return { saved };
      },
    }),
    defineTool({
      name: "forget",
      description: "Delete one saved note. Give its exact text from the memory, without the dash.",
      parameters: object({ note }, ["note"]),
      risk: Risk.Sensitive,
      summary: (args) => text.forget(oneLine(args.note)),
      run(args) {
        const deleted = oneLine(args.note);
        const holder = learned.notes().includes(deleted) ? learned : memory;
        holder.remove(deleted);
        return { deleted };
      },
    }),
  ];
}

function oneLine(text: string): string {
  return printableLine(text.replaceAll(/\s+/g, " ").trim());
}
