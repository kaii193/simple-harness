import { withoutControlCodes } from "../tools/printable.ts";
import { charactersOf } from "./width.ts";

export interface Key {
  name?: string | undefined;
  ctrl?: boolean | undefined;
  meta?: boolean | undefined;
  shift?: boolean | undefined;
}

export class LineEditor {
  readonly #history: string[] = [];
  #historyAt = 0;
  #draft = "";
  #text = "";
  #cursor = 0;

  get text(): string {
    return this.#text;
  }

  get beforeCursor(): string {
    return this.#text.slice(0, this.#cursor);
  }

  replace(text: string): void {
    this.#text = text;
    this.#cursor = text.length;
  }

  insert(piece: string): void {
    const clean = withoutControlCodes(piece.replaceAll(/\r\n?/g, "\n").replaceAll("\t", "  "));
    this.#text = this.beforeCursor + clean + this.#text.slice(this.#cursor);
    this.#cursor += clean.length;
  }

  submit(): string {
    const text = this.#text;
    if (text.trim() && this.#history.at(-1) !== text) this.#history.push(text);
    this.#historyAt = this.#history.length;
    this.#draft = "";
    this.replace("");
    return text;
  }

  press(typed: string | undefined, { name, ctrl, meta }: Key): void {
    const afterCursor = this.#text.slice(this.#cursor);
    if (name === "backspace") this.#deleteTo(ctrl || meta ? this.#wordStart() : this.#cursor - this.#previousSize());
    else if (name === "delete") this.#text = this.beforeCursor + afterCursor.slice(charactersOf(afterCursor)[0]?.length ?? 0);
    else if (name === "left") this.#cursor = ctrl || meta ? this.#wordStart() : this.#cursor - this.#previousSize();
    else if (name === "right") this.#cursor += ctrl || meta ? this.#nextWordSize() : charactersOf(afterCursor)[0]?.length ?? 0;
    else if (name === "up") this.#moveUp();
    else if (name === "down") this.#moveDown();
    else if (name === "home" || (ctrl && name === "a")) this.#cursor = this.#lineStart();
    else if (name === "end" || (ctrl && name === "e")) this.#cursor = this.#lineEnd();
    else if (ctrl && name === "u") this.#deleteTo(this.#lineStart());
    else if (ctrl && name === "w") this.#deleteTo(this.#wordStart());
    else if (typed && !ctrl && !meta) this.insert(typed);
  }

  #deleteTo(start: number): void {
    this.#text = this.#text.slice(0, start) + this.#text.slice(this.#cursor);
    this.#cursor = start;
  }

  #previousSize(): number {
    return charactersOf(this.beforeCursor).at(-1)?.length ?? 0;
  }

  #wordStart(): number {
    return this.beforeCursor.replace(/\S+\s*$|\s+$/, "").length;
  }

  #nextWordSize(): number {
    return /^\s*\S*/.exec(this.#text.slice(this.#cursor))![0].length;
  }

  #lineStart(): number {
    return this.beforeCursor.lastIndexOf("\n") + 1;
  }

  #lineEnd(): number {
    const end = this.#text.indexOf("\n", this.#cursor);
    return end < 0 ? this.#text.length : end;
  }

  #moveUp(): void {
    const start = this.#lineStart();
    if (start === 0) {
      this.#recall(this.#historyAt - 1);
      return;
    }
    const previousStart = this.#text.lastIndexOf("\n", start - 2) + 1;
    this.#cursor = Math.min(previousStart + this.#cursor - start, start - 1);
  }

  #moveDown(): void {
    const end = this.#lineEnd();
    if (end === this.#text.length) {
      this.#recall(this.#historyAt + 1);
      return;
    }
    const column = this.#cursor - this.#lineStart();
    this.#cursor = end + 1;
    this.#cursor = Math.min(end + 1 + column, this.#lineEnd());
  }

  #recall(at: number): void {
    if (at < 0 || at > this.#history.length || at === this.#historyAt) return;
    if (this.#historyAt === this.#history.length) this.#draft = this.#text;
    this.#historyAt = at;
    this.replace(this.#history[at] ?? this.#draft);
  }
}
