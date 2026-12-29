import { withoutControlCodes } from "../tools/printable.ts";
import { type Paint, paint as defaultPaint } from "./theme.ts";

const MAYBE_LINE_MARK = /^ *(#{0,6}|[-*]|`{1,2}|```[^\n]*)$/;
const FENCE = /^ *```[^\n]*\n?/;
const HEADING = /^#{1,6} +/;
const BULLET = /^( *)[-*] +/;
const PLAIN_RUN = /^[^*`\n]+/;

export class MarkdownStream {
  readonly #paint: Paint;
  #pending = "";
  #isLineStart = true;
  #isStrong = false;
  #isCode = false;
  #isHeading = false;
  #isInFence = false;

  constructor(paint: Paint = defaultPaint) {
    this.#paint = paint;
  }

  push(text: string): string {
    this.#pending += withoutControlCodes(text);
    return this.#drain(false);
  }

  end(): string {
    const rest = this.#drain(true);
    this.#startLine();
    this.#isInFence = false;
    return rest;
  }

  #drain(isFinal: boolean): string {
    let shown = "";
    while (this.#pending) {
      if (!isFinal && this.#mustWait()) break;
      shown += this.#isLineStart ? this.#takeLineMark() : this.#takeInline();
    }
    return shown;
  }

  #mustWait(): boolean {
    if (this.#isLineStart) return MAYBE_LINE_MARK.test(this.#pending);
    return this.#pending === "*" && !this.#isInFence;
  }

  #takeLineMark(): string {
    this.#isLineStart = false;
    if (this.#take(FENCE)) {
      this.#isInFence = !this.#isInFence;
      this.#isLineStart = true;
      return "";
    }
    if (this.#isInFence) return "  ";
    if (this.#take(HEADING)) {
      this.#isHeading = true;
      return "";
    }
    const bullet = this.#take(BULLET);
    return bullet ? `${bullet[1]}  ${this.#paint.accent("•")} ` : "";
  }

  #takeInline(): string {
    if (this.#take(/^\n/)) {
      this.#startLine();
      return "\n";
    }
    if (this.#isInFence) return this.#paint.accent(this.#take(/^[^\n]+/)![0]);
    if (!this.#isCode && this.#take(/^\*\*/)) {
      this.#isStrong = !this.#isStrong;
      return "";
    }
    if (this.#take(/^`/)) {
      this.#isCode = !this.#isCode;
      return "";
    }
    return this.#style((this.#take(PLAIN_RUN) ?? this.#take(/^\*/)!)[0]);
  }

  #style(text: string): string {
    if (this.#isCode) return this.#paint.accent(text);
    if (this.#isHeading) return this.#paint.title(text);
    return this.#isStrong ? this.#paint.strong(text) : text;
  }

  #take(pattern: RegExp): RegExpExecArray | null {
    const match = pattern.exec(this.#pending);
    if (match) this.#pending = this.#pending.slice(match[0].length);
    return match;
  }

  #startLine(): void {
    this.#isLineStart = true;
    this.#isStrong = false;
    this.#isCode = false;
    this.#isHeading = false;
  }
}
