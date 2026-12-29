import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { ToolError } from "../../src/index.ts";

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

function noteIn(line: string): string {
  return line.replace(BULLET, "").trim();
}
