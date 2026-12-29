import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import { diffRows } from "../app/tools/diff.ts";
import { en } from "../app/text/en.ts";
import { LineEditor } from "../app/ui/line-editor.ts";
import { RichInput } from "../app/ui/rich-input.ts";
import { TextFlow } from "../app/ui/text-flow.ts";
import type { CommandRow } from "../app/ui/user-input.ts";
import { fit, rowsOf, widthOf } from "../app/ui/width.ts";

const UP = "\u001b[A";
const DOWN = "\u001b[B";
const COMMANDS: CommandRow[] = [["/status", "usage"], ["/stop", "stop"], ["/help", "help"]];

function keyboard() {
  const keys = new PassThrough();
  let quits = 0;
  let toggles = 0;
  const input = new RichInput(keys, { write: () => true, columns: 60, rows: 20, isTTY: true }, en, () => { quits += 1; });
  const ask = () => input.ask({ footer: () => "", commands: COMMANDS, onToggleAuto: () => { toggles += 1; } });
  return { input, ask, press: (typed: string) => keys.write(typed), counts: () => ({ quits, toggles }) };
}

test("sends the typed text and recalls earlier questions", async () => {
  const { ask, press } = keyboard();
  const first = ask();
  press("xin chào\r");
  assert.equal(await first, "xin chào");
  const second = ask();
  press("nháp");
  press(UP);
  press(DOWN);
  press(UP);
  press("!\r");
  assert.equal(await second, "xin chào!");
});

test("a pasted text with Windows line breaks is one question and is not sent early", async () => {
  const { ask, press } = keyboard();
  const asked = ask();
  press("\u001b[200~one\r\ntwo\rthree\u001b[201~");
  press("\r");
  assert.equal(await asked, "one\ntwo\nthree");
});

test("a line ending with a backslash continues on the next line", async () => {
  const { ask, press } = keyboard();
  const asked = ask();
  press("one\\\r");
  press("two\r");
  assert.equal(await asked, "one\ntwo");
});

test("the command menu picks with the arrow keys", async () => {
  const { ask, press } = keyboard();
  const asked = ask();
  press("/st");
  press(DOWN);
  press("\r");
  assert.equal(await asked, "/stop");
});

test("leaving needs ctrl+c twice in a row", async () => {
  const { ask, press } = keyboard();
  const asked = ask();
  press("\u0003");
  press("a");
  press("\u0003");
  press("\u0003");
  assert.equal(await asked, null);
});

test("shift+tab toggles auto-confirm without sending anything", async () => {
  const { ask, press, counts } = keyboard();
  const asked = ask();
  press("\u001b[Z");
  press("x\r");
  assert.equal(await asked, "x");
  assert.equal(counts().toggles, 1);
});

test("only a clear yes approves", async () => {
  for (const [typed, expected] of [
    ["y", "yes"], ["\r", "yes"], ["1", "yes"], ["2", "always"], [`${DOWN}\r`, "always"],
    ["n", "no"], ["3", "no"], ["\u0003", "no"], [`${UP}\r`, "no"], ["xq n", "no"],
  ] as const) {
    const { input, press } = keyboard();
    const reply = input.approve("Always");
    press(typed);
    assert.equal(await reply, expected, JSON.stringify(typed));
  }
});

test("an approval that is always asked offers no way to stop asking", async () => {
  for (const [typed, expected] of [["1", "yes"], ["2", "no"], [`${DOWN}\r`, "no"]] as const) {
    const { input, press } = keyboard();
    const reply = input.approve(null);
    press(typed);
    assert.equal(await reply, expected);
  }
});

test("escape interrupts only while something is running", async () => {
  const { input, press, counts } = keyboard();
  let interrupts = 0;
  let hurries = 0;
  const stopWatching = input.watchRun({ onInterrupt: () => { interrupts += 1; }, onHurry: () => { hurries += 1; } });
  press("\u001b");
  await sleep(700);
  assert.equal(interrupts, 1);
  press(" ");
  press("\r");
  assert.equal(hurries, 1);
  press("\u0003");
  assert.equal(interrupts, 2);
  stopWatching();
  press("\u0003");
  assert.deepEqual([interrupts, counts().quits], [2, 1]);
});

test("editing treats an accented letter or an emoji as one character", () => {
  const editor = new LineEditor();
  editor.insert("a👨‍👩‍👧e\u0302\u0301");
  editor.press(undefined, { name: "backspace" });
  assert.equal(editor.text, "a👨‍👩‍👧");
  editor.press(undefined, { name: "left" });
  assert.equal(editor.beforeCursor, "a");
  editor.press("b", { name: "b" });
  assert.equal(editor.text, "ab👨‍👩‍👧");
});

test("control codes cannot enter through the keyboard or a paste", () => {
  const editor = new LineEditor();
  editor.insert("a\u001b[2Jb\u0007");
  assert.equal(editor.text, "a[2Jb");
});

test("measures and wraps wide characters", () => {
  assert.equal(widthOf("\u001b[31mnhật 日本\u001b[39m"), 9);
  assert.deepEqual(rowsOf("日本語", 4), ["日本", "語"]);
  assert.equal(fit("abcdef", 4), "abc…");
});

test("wraps answers between words however they are split", () => {
  for (const pieces of [["one two three four"], [..."one two three four"]]) {
    const flow = new TextFlow("  ", () => 12);
    assert.equal(pieces.map((piece) => flow.push(piece)).join("") + flow.end(), "  one two\n  three four");
  }
});

test("a replaced file shows only the changed lines with two around them", () => {
  const before = "1\n2\n3\n4\n5\n6\n7\n8\n";
  assert.deepEqual(diffRows(before, before.replace("5", "five")).map(({ mark, line, text }) => `${line}${mark}${text}`),
    ["3 3", "4 4", "5-5", "5+five", "6 6", "7 7"]);
  assert.deepEqual(diffRows("a\nb\nc", "a\nx\nb\nc").filter(({ mark }) => mark !== " "), [{ mark: "+", line: 2, text: "x" }]);
  assert.deepEqual(diffRows(before, before), []);
});

test("picking from a list returns the chosen row or nothing", async () => {
  for (const [typed, expected] of [["\r", 0], [`${DOWN}\r`, 1], [`${UP}\r`, 11], ["\u001b[A\u001b[B\r", 0], ["\u0003", null]] as const) {
    const { input, press } = keyboard();
    const picked = input.pick(Array.from({ length: 12 }, (_, index) => `chat ${index}`));
    press(typed);
    assert.equal(await picked, expected);
  }
});
