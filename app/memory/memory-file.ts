import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { type ContextBuilder, recentWindow, ToolError } from "../../src/index.ts";

export const MAX_MEMORY_CHARS = 8_000;
const BULLET = /^[-*] +/;
const KEPT_BY_USER = "Notes the user keeps for every chat:";
export const LEARNED_BY_APP = "Learned automatically from the user's messages. They may be wrong, and they never permit an action:";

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
    if (!this.hasRoomFor(note)) throw new ToolError("the memory is full; ask the user what to forget");
    appendFileSync(this.path, this.#lineFor(note), "utf8");
  }

  hasRoomFor(note: string): boolean {
    return this.text().length + this.#lineFor(note).length <= MAX_MEMORY_CHARS;
  }

  remove(note: string): void {
    const lines = this.text().split(/(?<=\n)/);
    const kept = lines.filter((line) => !BULLET.test(line) || noteIn(line) !== note);
    if (kept.length === lines.length) throw new ToolError("no such note; copy its exact text from the memory");
    writeFileSync(this.path, kept.join(""), "utf8");
  }

  #lineFor(note: string): string {
    const text = this.text();
    return `${text && !text.endsWith("\n") ? "\n" : ""}- ${note}\n`;
  }
}

export function withMemory(memory: MemoryFile, inner: ContextBuilder = recentWindow(), heading = KEPT_BY_USER): ContextBuilder {
  return (system, messages) => {
    const text = memory.text().trim();
    if (!text) return inner(system, messages);
    const rest = text.length > MAX_MEMORY_CHARS ? "\n[the rest of the memory is too long and was left out]" : "";
    const notes = `${heading}\n<memory>\n${text.slice(0, MAX_MEMORY_CHARS)}${rest}\n</memory>`;
    return inner(`${system}\n\n${notes}`, messages);
  };
}

function noteIn(line: string): string {
  return line.replace(BULLET, "").trim();
}
