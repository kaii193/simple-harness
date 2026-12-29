import type { Output } from "./screen.ts";
import { widthOf } from "./width.ts";

const HIDE_CURSOR = "\u001b[?25l";
const SHOW_CURSOR = "\u001b[?25h";

export interface CursorPlace {
  row: number;
  column: number;
}

export class Region {
  readonly #output: Output;
  #rowsToCursor: readonly number[] = [];
  #isShown = false;

  constructor(output: Output) {
    this.#output = output;
  }

  draw(rows: readonly string[], cursor?: CursorPlace): void {
    const place = cursor ?? { row: rows.length - 1, column: 0 };
    const up = rows.length - 1 - place.row;
    this.#output.write([
      HIDE_CURSOR, this.#eraser(), rows.join("\n"),
      up > 0 ? `\u001b[${up}A` : "", "\r", place.column > 0 ? `\u001b[${place.column}C` : "",
      cursor ? SHOW_CURSOR : "",
    ].join(""));
    this.#rowsToCursor = [...rows.slice(0, place.row).map(widthOf), place.column + 1];
    this.#isShown = true;
  }

  clear(): void {
    if (!this.#isShown) return;
    this.#output.write(`${this.#eraser()}${SHOW_CURSOR}`);
    this.#isShown = false;
  }

  #eraser(): string {
    if (!this.#isShown) return "";
    const columns = this.#output.columns ?? Infinity;
    const up = this.#rowsToCursor.reduce((total, width) => total + Math.max(1, Math.ceil(width / columns)), 0) - 1;
    return `${up > 0 ? `\u001b[${up}A` : ""}\r\u001b[J`;
  }
}
