import { withoutControlCodes } from "../tools/printable.ts";
import { tableText } from "./table.ts";
import { type Paint, paint as defaultPaint } from "./theme.ts";

const MAYBE_LINE_MARK = /^ *(#{0,6}|[-*]|`{1,2}|```[^\n]*)$/;
const FENCE = /^ *```[^\n]*\n?/;
const HEADING = /^#{1,6} +/;
const BULLET = /^( *)[-*] +/;
const PLAIN_RUN = /^[^*`[\n]+/;
const LINK = /^\[([^\]\n]+)\]\(([^)\s]+)\)/;
const MAYBE_LINK = /^\[[^\]\n]{0,200}(?:\](?:\([^)\s]*)?)?$/;
const SLANTED = /^\*([^*\s](?:[^*\n]*[^*\s])?)\*/;
const MAYBE_SLANTED = /^\*(?:[^*\s][^*\n]{0,200})?$/;
const TABLE_START = /^ *\|/;
const TABLE_LINES = /^(?: *\|[^\n]*(?:\n|$))+/;
const WHOLE_TABLE_LINES = /^(?: *\|[^\n]*\n)*/;
const MAYBE_TABLE_LINE = /^ *(?:\||$)/;
const WORD_END = /[\p{L}\p{N}]$/u;

export class MarkdownStream {
  readonly #paint: Paint;
  readonly #width: () => number;
  #pending = "";
  #isLineStart = true;
  #isStrong = false;
  #isCode = false;
  #isHeading = false;
  #isInFence = false;
  #isAfterWord = false;

  constructor(paint: Paint = defaultPaint, width: () => number = () => Infinity) {
    this.#paint = paint;
    this.#width = width;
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
    if (this.#isLineStart) return MAYBE_LINE_MARK.test(this.#pending) || (!this.#isInFence && this.#isTableOpen());
    if (this.#isInFence || this.#isCode) return false;
    if (this.#pending === "*") return true;
    return MAYBE_LINK.test(this.#pending) || (!this.#isAfterWord && MAYBE_SLANTED.test(this.#pending));
  }

  #isTableOpen(): boolean {
    if (!TABLE_START.test(this.#pending)) return false;
    return MAYBE_TABLE_LINE.test(this.#pending.replace(WHOLE_TABLE_LINES, ""));
  }

  #inline(text: string): string {
    const stream = new MarkdownStream(this.#paint);
    stream.#isLineStart = false;
    stream.#pending = text;
    return stream.end();
  }

  #takeLineMark(): string {
    const table = this.#isInFence ? null : this.#take(TABLE_LINES);
    if (table) {
      const look = { paint: this.#paint, width: this.#width(), inline: (text: string) => this.#inline(text) };
      return `${tableText(table[0], look)}${table[0].endsWith("\n") ? "\n" : ""}`;
    }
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
    const link = this.#isCode ? null : this.#take(LINK);
    if (link) return this.#link(link[1]!, link[2]!);
    const slanted = this.#isCode || this.#isAfterWord ? null : this.#take(SLANTED);
    if (slanted) return this.#paint.slanted(this.#style(slanted[1]!));
    return this.#style((this.#take(PLAIN_RUN) ?? this.#take(/^[*[]/)!)[0]);
  }

  #link(label: string, address: string): string {
    return label === address ? this.#paint.quiet(address) : `${this.#style(label)} ${this.#paint.quiet(`(${address})`)}`;
  }

  #style(text: string): string {
    if (this.#isCode) return this.#paint.accent(text);
    if (this.#isHeading) return this.#paint.title(text);
    return this.#isStrong ? this.#paint.strong(text) : text;
  }

  #take(pattern: RegExp): RegExpExecArray | null {
    const match = pattern.exec(this.#pending);
    if (!match) return null;
    this.#pending = this.#pending.slice(match[0].length);
    this.#isAfterWord = WORD_END.test(match[0]);
    return match;
  }

  #startLine(): void {
    this.#isLineStart = true;
    this.#isStrong = false;
    this.#isCode = false;
    this.#isHeading = false;
  }
}
