import { emitKeypressEvents } from "node:readline";
import type { Text } from "../text/en.ts";
import { type Key, LineEditor } from "./line-editor.ts";
import { Region } from "./region.ts";
import type { Output } from "./screen.ts";
import { paint } from "./theme.ts";
import type { Approval, AskOptions, CommandRow, RunKeys, UserInput } from "./user-input.ts";
import { fit, rowsOf, widthOf } from "./width.ts";

const PASTE_ON = "\u001b[?2004h";
const PASTE_OFF = "\u001b[?2004l";
const SHOW_CURSOR = "\u001b[?25h";
const DEFAULT_COLUMNS = 80;
const DEFAULT_ROWS = 24;
const MAX_MENU_ROWS = 10;
const ROWS_AROUND_TEXT = 4;
const COMMAND_WIDTH = 14;

type KeyHandler = (typed: string | undefined, key: Key) => void;

export interface KeyboardInput extends NodeJS.ReadableStream {
  setRawMode?(isRaw: boolean): unknown;
}

export class RichInput implements UserInput {
  readonly #input: KeyboardInput;
  readonly #output: Output;
  readonly #text: Text;
  readonly #region: Region;
  readonly #editor = new LineEditor();
  readonly #quit: () => void;
  #handler: KeyHandler | null = null;

  constructor(input: KeyboardInput, output: Output, text: Text, quit: () => void) {
    this.#input = input;
    this.#output = output;
    this.#text = text;
    this.#quit = quit;
    this.#region = new Region(output);
    emitKeypressEvents(input);
    input.setRawMode?.(true);
    input.on("keypress", this.#onKey);
    input.resume();
    output.write(PASTE_ON);
  }

  close(): void {
    this.#input.off("keypress", this.#onKey);
    this.#input.setRawMode?.(false);
    this.#input.pause();
    this.#output.write(`${PASTE_OFF}${SHOW_CURSOR}`);
  }

  ask({ footer, commands, onToggleAuto }: AskOptions): Promise<string | null> {
    let chosen = 0;
    let isPasting = false;
    let previousKey: string | undefined;
    let isLeaving = false;
    const matches = () => matchingCommands(this.#editor.text, commands);
    const draw = () => this.#drawInput(isLeaving ? this.#text.input.pressAgain : footer(), matches(), chosen);

    return this.#withKeys((finish) => {
      draw();
      return (typed, key) => {
        if (key.name === "paste-start") isPasting = true;
        if (key.name === "paste-end") isPasting = false;
        if (key.name === "paste-start") return;
        if (isPasting) {
          const isSecondHalfOfBreak = key.name === "enter" && previousKey === "return";
          previousKey = key.name;
          if (isSecondHalfOfBreak) return;
          if (key.name === "return" || key.name === "enter") this.#editor.insert("\n");
          else if (typed) this.#editor.insert(typed);
          return;
        }
        const wasLeaving = isLeaving;
        isLeaving = false;
        const menu = matches();
        const isEmpty = !this.#editor.text;
        if (key.ctrl && key.name === "c") {
          if (wasLeaving) return finish(null);
          this.#editor.replace("");
          isLeaving = true;
        } else if (key.ctrl && key.name === "d" && isEmpty) return finish(null);
        else if (key.name === "tab" && key.shift) onToggleAuto();
        else if (menu.length && (key.name === "up" || key.name === "down")) {
          chosen = (chosen + (key.name === "up" ? -1 : 1) + menu.length) % menu.length;
        } else if (menu.length && key.name === "tab") this.#editor.replace(menu[chosen]![0]);
        else if (key.name === "escape") this.#editor.replace("");
        else if (key.name === "enter" || (key.name === "return" && key.meta)) this.#editor.insert("\n");
        else if (key.name === "return" && this.#editor.beforeCursor.endsWith("\\")) {
          this.#editor.press(undefined, { name: "backspace" });
          this.#editor.insert("\n");
        } else if (key.name === "return") {
          if (menu.length) this.#editor.replace(menu[chosen]![0]);
          if (this.#editor.text.trim()) return finish(this.#editor.submit());
        } else if (key.name !== "tab") {
          this.#editor.press(typed, key);
          chosen = 0;
        }
        draw();
      };
    }, draw);
  }

  approve(always: string | null): Promise<Approval> {
    const { yes, no } = this.#text.run.choices;
    const choices: [Approval, string][] = [["yes", yes], ...(always === null ? [] : [["always", always] as [Approval, string]]), ["no", no]];
    let chosen = 0;
    const draw = () => this.#region.draw([
      ...choices.map(([, label], index) => {
        const row = fit(`${index + 1}. ${label}`, this.#columns() - 6);
        return index === chosen ? paint.accent(`  ► ${row}`) : `    ${row}`;
      }),
      paint.quiet(fit(`  ${this.#text.run.choiceHint}`, this.#columns() - 1)),
    ]);

    return this.#withKeys((finish) => {
      draw();
      return (typed, key) => {
        const byNumber = choices[Number(typed) - 1];
        if (key.name === "escape" || key.name === "n" || (key.ctrl && key.name === "c")) return finish("no");
        if (key.name === "y") return finish("yes");
        if (byNumber) return finish(byNumber[0]);
        if (key.name === "return") return finish(choices[chosen]![0]);
        if (key.name === "up") chosen = (chosen + choices.length - 1) % choices.length;
        if (key.name === "down") chosen = (chosen + 1) % choices.length;
        draw();
      };
    }, draw);
  }

  pick(rows: readonly string[], start = 0): Promise<number | null> {
    let chosen = start;
    const draw = () => {
      const first = Math.max(0, chosen - MAX_MENU_ROWS + 1);
      this.#region.draw([
        ...rows.slice(first, first + MAX_MENU_ROWS).map((row, index) => {
          const shown = fit(row, this.#columns() - 6);
          return first + index === chosen ? paint.accent(`  ► ${shown}`) : `    ${shown}`;
        }),
        paint.quiet(fit(`  ${this.#text.commands.pickHint}`, this.#columns() - 1)),
      ]);
    };

    return this.#withKeys((finish) => {
      draw();
      return (_typed, key) => {
        if (key.name === "escape" || (key.ctrl && key.name === "c")) return finish(null);
        if (key.name === "return") return finish(chosen);
        if (key.name === "up") chosen = (chosen + rows.length - 1) % rows.length;
        if (key.name === "down") chosen = (chosen + 1) % rows.length;
        draw();
      };
    }, draw);
  }

  watchRun({ onInterrupt, onHurry }: RunKeys): () => void {
    this.#handler = (_typed, { name, ctrl }) => {
      if (name === "escape" || (ctrl && name === "c")) onInterrupt();
      if (name === "space") onHurry();
    };
    return () => { this.#handler = null; };
  }

  readonly #onKey = (typed: string | undefined, key: Key): void => {
    if (this.#handler) this.#handler(typed, key);
    else if (key.ctrl && key.name === "c") this.#quit();
  };

  #withKeys<T>(start: (finish: (value: T) => void) => KeyHandler, redraw: () => void): Promise<T> {
    return new Promise((resolve) => {
      this.#output.on?.("resize", redraw);
      this.#handler = start((value) => {
        this.#output.off?.("resize", redraw);
        this.#handler = null;
        this.#region.clear();
        resolve(value);
      });
    });
  }

  #drawInput(footer: string, menu: readonly CommandRow[], chosen: number): void {
    const columns = this.#columns();
    const width = columns - 4;
    const rows = this.#editor.text.split("\n").flatMap((line) => rowsOf(line, width));
    const before = this.#editor.beforeCursor.split("\n").flatMap((line) => rowsOf(line, width));
    const cursor = { row: before.length - 1, column: widthOf(before.at(-1)!) };
    const room = Math.max(1, (this.#output.rows ?? DEFAULT_ROWS) - ROWS_AROUND_TEXT - menuSize(menu));
    const first = Math.max(0, cursor.row - room + 1);
    const rule = paint.quiet("─".repeat(columns - 1));
    this.#region.draw([
      rule,
      ...rows.slice(first, first + room).map((row, index) => `${first + index === 0 ? paint.accent("> ") : "  "}${row}`),
      rule,
      ...(menu.length ? menuRows(menu, chosen, columns) : [paint.quiet(fit(`  ${footer}`, columns - 1))]),
    ], { row: 1 + cursor.row - first, column: 2 + cursor.column });
  }

  #columns(): number {
    return Math.max(20, this.#output.columns ?? DEFAULT_COLUMNS);
  }
}

function matchingCommands(typed: string, commands: readonly CommandRow[]): CommandRow[] {
  if (!typed.startsWith("/")) return [];
  return commands.filter(([name]) => name.startsWith(typed.toLowerCase()));
}

function menuSize(menu: readonly CommandRow[]): number {
  return Math.min(menu.length, MAX_MENU_ROWS);
}

function menuRows(menu: readonly CommandRow[], chosen: number, columns: number): string[] {
  const first = Math.max(0, chosen - MAX_MENU_ROWS + 1);
  return menu.slice(first, first + MAX_MENU_ROWS).map(([name, meaning], index) => {
    const row = fit(`  ${name.padEnd(COMMAND_WIDTH)} ${meaning}`, columns - 1);
    return first + index === chosen ? paint.accent(row) : paint.quiet(row);
  });
}
