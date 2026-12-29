import type { HarnessEvent, RunResult } from "../../src/index.ts";
import type { Text } from "../text/en.ts";
import { APP_NAME } from "../text/name.ts";
import { printable, printableLine } from "../tools/printable.ts";
import { MarkdownStream } from "./markdown.ts";
import { TextFlow } from "./text-flow.ts";
import { TextPacer } from "./text-pacer.ts";
import { paint } from "./theme.ts";
import { fit } from "./width.ts";

const SPINNER_FRAMES = ["·", "•", "●", "•"];
const SPINNER_MS = 150;
const CLEAR_LINE = "\r\u001b[2K";
const CLEAR_REST = "\u001b[K";
const HIDE_CURSOR = "\u001b[?25l";
const SHOW_CURSOR = "\u001b[?25h";
const CLEAR_SCREEN = "\u001b[2J\u001b[3J\u001b[H";
const MAX_SUBJECT_CHARS = 60;
const DEFAULT_COLUMNS = 80;
const ANSWER_MARGIN = 3;
const DIFF_ROW = /^ *\d+ ([+-]) /;

export interface Output {
  write(text: string): unknown;
  on?(event: "resize", listener: () => void): unknown;
  off?(event: "resize", listener: () => void): unknown;
  isTTY?: boolean;
  columns?: number;
  rows?: number;
}

export class Screen {
  readonly #output: Output;
  readonly #text: Text;
  readonly #markdown: MarkdownStream;
  readonly #flow: TextFlow;
  readonly #pacer = new TextPacer((piece) => this.#showPiece(piece));
  readonly #startedTools = new Map<string, string>();
  #spinner: NodeJS.Timeout | null = null;
  #isMidLine = false;
  #isAnswering = false;
  #isStopped = false;
  #isCut = false;
  #note: string | null = null;
  #runStarted = 0;
  #runTokens = 0;

  constructor(output: Output, text: Text) {
    this.#output = output;
    this.#text = text;
    this.#markdown = new MarkdownStream(paint, () => output.isTTY ? this.#columns() - ANSWER_MARGIN : Infinity);
    this.#flow = new TextFlow("  ", () => output.isTTY ? this.#columns() - 1 : Infinity);
  }

  welcome(): void {
    this.line(paint.title(`  ${APP_NAME.toUpperCase()}`));
    this.line(`  ${this.#text.start.welcome(new Date().getHours())}`);
  }

  clear(): void {
    this.#stopSpinner();
    if (this.#output.isTTY) this.#output.write(CLEAR_SCREEN);
  }

  line(text = ""): void {
    this.#stopSpinner();
    this.#output.write(`${this.#isMidLine ? "\n" : ""}${text}\n`);
    this.#isMidLine = false;
  }

  showQuestion(question: string): void {
    question.split("\n").forEach((row, index) => this.line(paint.quiet(`${index ? " " : ">"} ${printable(row)}`)));
  }

  showAnswer(answer: string): void {
    this.#showPiece(answer);
    this.#endAnswer();
  }

  startRun(): void {
    this.#runStarted = Date.now();
    this.#runTokens = 0;
    this.#isStopped = false;
    this.#isCut = false;
    this.startThinking();
  }

  startThinking(): void {
    this.#spin(this.#text.run.thinking);
  }

  showText(text: string): void {
    if (this.#isStopped) return;
    if (this.#output.isTTY) this.#pacer.push(text);
    else this.#showPiece(text);
  }

  finishText(): Promise<void> {
    return this.#pacer.finish();
  }

  hurryText(): void {
    this.#pacer.rush();
  }

  stopText(): void {
    this.#isStopped = true;
    this.#isCut = this.#pacer.drop();
  }

  #showPiece(text: string): void {
    const painted = this.#markdown.push(text);
    if (this.#isAnswering) {
      this.#write(this.#flow.push(painted));
      return;
    }
    const start = painted.replace(/^\s+/, "");
    if (!start) return;
    this.line();
    this.#isAnswering = true;
    this.#flow.startAfterMark();
    this.#write(`${paint.strong("●")} ${this.#flow.push(start)}`);
  }

  async showEvent({ kind, data }: HarnessEvent): Promise<void> {
    if (kind === "model_replied") {
      await this.finishText();
      this.#endAnswer();
      this.#runTokens += Number(data.tokens) || 0;
    }
    if (kind === "history_summarized") {
      this.line(paint.quiet(`  · ${this.#text.run.summarized}`));
      this.startThinking();
    }
    if (kind === "tool_started") this.#toolStarted(data);
    if (kind === "tool_finished") this.#toolFinished(data);
  }

  noteResult(note: string | null): void {
    this.#note = note;
  }

  showSwitch(from: string, to: string, reason: string): void {
    this.#pacer.rush();
    const why = printableLine(this.#text.explainError(reason));
    this.line(paint.warning(`  ! ${this.#text.run.switched(from, why, to)}`));
    this.startThinking();
  }

  showApproval(summary: string, { isAuto }: { isAuto: boolean }): void {
    this.line();
    this.line(paint.warning(`  ┌─ ${this.#text.run.needsApproval}`));
    for (const row of printable(summary).split("\n")) this.line(`${paint.warning("  │")} ${paintDiff(row)}`);
    this.line(paint.warning(isAuto ? `  └─ ${this.#text.run.autoApproved}` : "  └─"));
  }

  async showEnd({ status, error, usage }: RunResult): Promise<void> {
    await this.finishText();
    this.#endAnswer();
    if (this.#output.isTTY) this.#output.write(SHOW_CURSOR);
    const reasons: Partial<Record<RunResult["status"], string>> = this.#text.run.stopped;
    const why = status === "cancelled" ? "" : printableLine(this.#text.explainError(error ?? ""));
    if (status !== "done") this.line(paint.bad(`  × ${reasons[status] ?? status}${why && `: ${why}`}`));
    if (status === "done" && this.#isCut) this.line(paint.bad(`  × ${this.#text.run.stopped.cancelled}`));
    if (status === "cancelled") return;
    const seconds = (usage.ms / 1000).toLocaleString(this.#text.locale, { maximumFractionDigits: 1 });
    this.line();
    this.line(paint.quiet(`  ${this.#text.run.usage(usage.tokens.toLocaleString(this.#text.locale), seconds)}`));
  }

  #toolStarted({ callId, tool, arguments: args }: Record<string, unknown>): void {
    const label = `${this.#labelOf(tool)}${subjectOf(args)}`;
    this.#startedTools.set(String(callId), label);
    this.#note = null;
    this.#spin(label);
  }

  #toolFinished({ callId, tool, outcome }: Record<string, unknown>): void {
    const started = this.#startedTools.get(String(callId));
    this.#startedTools.delete(String(callId));
    const color = outcome === "done" ? paint.good : outcome === "unknown" ? paint.warning : paint.bad;
    const { failed, notRun, uncertain } = this.#text.run;
    const result = outcome === "done" ? this.#note
      : outcome === "unknown" ? uncertain
      : started ? failed : notRun;
    this.line();
    this.line(`${color("●")} ${started ?? this.#labelOf(tool)}`);
    if (result) this.line(paint.quiet(`  └ ${result}`));
    this.#note = null;
    this.startThinking();
  }

  #labelOf(tool: unknown): string {
    return this.#text.tools[String(tool)] ?? printableLine(String(tool));
  }

  #endAnswer(): void {
    const rest = this.#markdown.end();
    if (!this.#isAnswering) {
      if (rest.trim()) this.#showPiece(rest);
      if (!this.#isAnswering) return;
      this.#write(this.#markdown.end());
    } else {
      this.#write(this.#flow.push(rest));
    }
    this.#write(this.#flow.end());
    this.#isAnswering = false;
    if (this.#isMidLine) this.#write("\n");
  }

  #write(text: string): void {
    if (!text) return;
    this.#stopSpinner();
    this.#output.write(text);
    this.#isMidLine = !text.endsWith("\n");
  }

  #spin(label: string): void {
    if (!this.#output.isTTY) return;
    this.#stopSpinner();
    if (this.#isMidLine) this.line();
    this.#output.write(`${HIDE_CURSOR}\n`);
    let frame = 0;
    const draw = () => {
      const mark = SPINNER_FRAMES[frame++ % SPINNER_FRAMES.length]!;
      const seconds = Math.floor((Date.now() - this.#runStarted) / 1000);
      const details = this.#text.run.progress(seconds, this.#runTokens.toLocaleString(this.#text.locale));
      const row = fit(`${label}… (${details})`, this.#columns() - 4);
      this.#output.write(`\r${paint.accent(mark)} ${paint.quiet(row)}${CLEAR_REST}`);
    };
    draw();
    this.#spinner = setInterval(draw, SPINNER_MS);
  }

  #stopSpinner(): void {
    if (!this.#spinner) return;
    clearInterval(this.#spinner);
    this.#spinner = null;
    this.#output.write(`${CLEAR_LINE}\u001b[1A`);
  }

  #columns(): number {
    return this.#output.columns ?? DEFAULT_COLUMNS;
  }
}

function paintDiff(row: string): string {
  const mark = DIFF_ROW.exec(row)?.[1];
  if (mark === "+") return paint.good(row);
  return mark === "-" ? paint.bad(row) : row;
}

function subjectOf(args: unknown): string {
  if (typeof args !== "object" || args === null) return "";
  const { path, query, url, id, note, command, task } = args as Record<string, unknown>;
  const subject = [path, query, url, id, note, command, task].find((value) => typeof value === "string");
  return typeof subject === "string" ? ` (${fit(printableLine(subject), MAX_SUBJECT_CHARS)})` : "";
}
