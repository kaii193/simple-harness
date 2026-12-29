import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { type ContextBuilder, recentWindow, ToolError } from "../../src/index.ts";

export const MAX_MEMORY_CHARS = 8_000;
const BULLET = /^[-*] +/;

export class MemoryFile {
  readonly path: string;

  constructor(path: string) {
    this.path = path;
  }

  text(): string {
    try {
      return readFileSync(this.path, "utf8").replace(/^\ufeff/, "");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
      throw error;
    }
  }

  notes(): string[] {
    return this.text().split(/\r?\n/).filter((line) => BULLET.test(line)).map(noteIn);
  }

  add(note: string): void {
    if (this.notes().includes(note)) return;
    const text = this.text();
    const line = `${text && !text.endsWith("\n") ? "\n" : ""}- ${note}\n`;
    if (text.length + line.length > MAX_MEMORY_CHARS) throw new ToolError("the memory is full; ask the user what to forget");
    appendFileSync(this.path, line, "utf8");
  }

  remove(note: string): void {
    const lines = this.text().split(/(?<=\n)/);
    const kept = lines.filter((line) => !BULLET.test(line) || noteIn(line) !== note);
    if (kept.length === lines.length) throw new ToolError("no such note; copy its exact text from the memory");
    writeFileSync(this.path, kept.join(""), "utf8");
  }
}

export function withMemory(memory: MemoryFile, inner: ContextBuilder = recentWindow()): ContextBuilder {
  return (system, messages) => {
    const text = memory.text().trim();
    if (!text) return inner(system, messages);
    const rest = text.length > MAX_MEMORY_CHARS ? "\n[the rest of the memory is too long and was left out]" : "";
    const notes = `Notes the user keeps for every chat:\n<memory>\n${text.slice(0, MAX_MEMORY_CHARS)}${rest}\n</memory>`;
    return inner(`${system}\n\n${notes}`, messages);
  };
}

function noteIn(line: string): string {
  return line.replace(BULLET, "").trim();
}
