import { widthOf } from "./width.ts";

const PIECES = /\u001b\[[0-9;]*m|\n|[ \t]+|[^\s\u001b]+/g;

export class TextFlow {
  readonly #indent: string;
  readonly #width: () => number;
  #column = 0;
  #word = "";
  #space = "";

  constructor(indent: string, width: () => number) {
    this.#indent = indent;
    this.#width = width;
  }

  startAfterMark(): void {
    this.#column = this.#indent.length;
    this.#space = "";
  }

  push(text: string): string {
    let shown = "";
    for (const [piece] of text.matchAll(PIECES)) {
      if (piece === "\n") {
        shown += `${this.end()}\n`;
        this.#column = 0;
        this.#space = "";
      } else if (/^[ \t]/.test(piece)) {
        shown += this.end();
        this.#space += piece;
      } else {
        this.#word += piece;
      }
    }
    return shown;
  }

  end(): string {
    const word = this.#word;
    const size = widthOf(word);
    this.#word = "";
    if (size === 0) return word;
    const space = this.#space;
    this.#space = "";
    if (this.#column === 0) return this.#place(`${this.#indent}${space}`, word, size);
    const isTooLong = this.#column + space.length + size > this.#width();
    if (!isTooLong) return this.#place(space, word, size);
    this.#column = 0;
    return `\n${this.#place(this.#indent, word, size)}`;
  }

  #place(before: string, word: string, size: number): string {
    this.#column += before.length + size;
    return `${before}${word}`;
  }
}
