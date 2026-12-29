import assert from "node:assert/strict";
import { test } from "node:test";
import { stripVTControlCharacters } from "node:util";
import { type HarnessEvent, type RunResult, ScriptedModel } from "../src/index.ts";
import { type CommandContext, runCommand } from "../app/commands.ts";
import { MemoryFile } from "../app/memory/memory-file.ts";
import { SwitchModel } from "../app/models/switch-model.ts";
import { UsageMeter } from "../app/quota/usage-meter.ts";
import { en } from "../app/text/en.ts";
import { textFrom } from "../app/text/language.ts";
import { vi } from "../app/text/vi.ts";
import { UndoLog } from "../app/workspace/undo-log.ts";
import { MarkdownStream } from "../app/ui/markdown.ts";
import { Screen } from "../app/ui/screen.ts";

const tag = (name: string) => (text: string) => `<${name}>${text}</${name}>`;
const tags = {
  strong: tag("b"), slanted: tag("i"), quiet: tag("q"), accent: tag("a"), title: tag("h"), good: tag("g"), warning: tag("w"), bad: tag("x"),
};
const SAMPLE = "# Tiêu đề\n- **Một** và `mã`\n  - hai\n2 * 3 = 6\n```ts\nconst a = **b**;\n```\n#không phải tiêu đề\nhết";

function render(pieces: string[]): string {
  const stream = new MarkdownStream(tags);
  return pieces.map((piece) => stream.push(piece)).join("") + stream.end();
}

test("shows headings, bullets, bold and code without their marks", () => {
  assert.equal(render([SAMPLE]), [
    "<h>Tiêu đề</h>", "  <a>•</a> <b>Một</b> và <a>mã</a>", "    <a>•</a> hai", "2 * 3 = 6",
    "  <a>const a = **b**;</a>", "#không phải tiêu đề", "hết",
  ].join("\n"));
});

test("shows the same words however the answer is split", () => {
  const words = (text: string) => text.replaceAll(/<\/?[a-z]>/g, "");
  for (const size of [1, 2, 3, 5]) {
    const pieces = SAMPLE.match(new RegExp(`[^]{1,${size}}`, "g"))!;
    assert.equal(words(render(pieces)), words(render([SAMPLE])));
  }
});

const TABLE = "| Giải | TP.HCM | Cà Mau |\n|---|:---:|--:|\n| Tám | 59 | *16* |\n| Đặc biệt | **264383** | [x](http://a.b) |\n";

test("lines up tables however they arrive", () => {
  const expected = [
    "<b>Giải</b>    <q> │ </q><b>TP.HCM</b><q> │ </q><b>Cà Mau</b>",
    "<q>─────────┼────────┼───────────────</q>",
    "Tám     <q> │ </q>59    <q> │ </q><i>16</i>",
    "Đặc biệt<q> │ </q><b>264383</b><q> │ </q>x <q>(http://a.b)</q>",
    "sau",
  ].join("\n");
  const plain = (text: string) => text.replaceAll(/<\/?[a-z]>/g, "").replaceAll(/ +/g, " ").replaceAll(/─+/g, "─");
  for (const size of [1, 3, 500]) assert.equal(plain(render((TABLE + "sau").match(new RegExp(`[^]{1,${size}}`, "g"))!)), plain(expected));
});

test("table columns start at the same place", () => {
  const rows = stripVTControlCharacters(new MarkdownStream().push(`${TABLE}\n`)).trimEnd().split("\n");
  const borders = rows.map((row) => [...row.matchAll(/[│┼]/g)].map(({ index }) => index).join());
  assert.deepEqual([...new Set(borders)], ["9,18"]);
});

test("a table wider than the window becomes a list", () => {
  const stream = new MarkdownStream(tags, () => 20);
  assert.equal(stream.push("| A | B |\n|---|---|\n| a long first cell | second |\n\n"), "<b>A:</b> a long first cell\n<b>B:</b> second\n\n");
});

test("shows links with their address and slanted words, and leaves other marks alone", () => {
  for (const [source, expected] of [
    ["see [VOH](https://voh.vn), ok", "see VOH <q>(https://voh.vn)</q>, ok"],
    ["có *lô* 59", "có <i>lô</i> 59"],
    ["2*3*4 [1] a [b", "2*3*4 [1] a [b"],
    ["`a*b*[c](d)`", "<a>a</a><a>*</a><a>b</a><a>*</a><a>[</a><a>c](d)</a>"],
    ["| only one line", "| only one line"],
  ] as const) {
    const plain = (text: string) => text.replaceAll(/<\/?a>/g, "");
    assert.equal(plain(render([...source])), plain(expected));
  }
});

test("an answer cannot send control codes to the terminal", () => {
  assert.equal(render(["a\u001b[2J\u001b]0;x\u0007b\r\u009b1mc"]), "a[2J]0;xb1mc");
});

function screenOn(isTTY: boolean, text = vi) {
  const writes: string[] = [];
  const screen = new Screen({ isTTY, write: (piece) => writes.push(piece) }, text);
  const event = (kind: string, data: Record<string, unknown>): HarnessEvent => ({ at: "", kind, sessionId: "s", actor: "an", data });
  const plain = () => stripVTControlCharacters(writes.join(""));
  return { screen, writes, plain, event };
}

const DONE: RunResult = {
  sessionId: "s", status: "done", text: "", receipts: [], usage: { steps: 1, tokens: 1500, ms: 2100 },
  totalTokens: 1500, approval: null, error: null,
};

test("tells finished, refused and uncertain tools apart", async () => {
  const { screen, plain, event } = screenOn(false);
  screen.showText("Để xem");
  await screen.showEvent(event("model_replied", {}));
  await screen.showEvent(event("tool_started", { callId: "1", tool: "read_file", arguments: { path: "a\u001b[2J.txt" } }));
  screen.noteResult(vi.notes.linesRead(4));
  await screen.showEvent(event("tool_finished", { callId: "1", tool: "read_file", outcome: "done" }));
  await screen.showEvent(event("tool_finished", { callId: "2", tool: "write_file", outcome: "failed" }));
  await screen.showEvent(event("tool_finished", { callId: "3", tool: "other", outcome: "unknown" }));
  assert.equal(plain(), [
    "", "● Để xem", "", "● Đọc file (a?[2J.txt)", "  └ đã đọc 4 dòng", "", "● Ghi file", "  └ không thực hiện",
    "", "● other", "  └ không rõ đã xong chưa", "",
  ].join("\n"));
});

test("shows the whole request before asking and the reason when a run stops", async () => {
  const { screen, plain } = screenOn(false);
  screen.showApproval("Tạo mới a.txt\n---\nxin chào", { isAuto: false });
  await screen.showEnd({ ...DONE, status: "error", error: "HTTP 402" });
  assert.match(plain(), /│ Tạo mới a\.txt\n {2}│ ---\n {2}│ xin chào\n/);
  assert.match(plain(), /× Không hỏi được AI: HTTP 402\n\n {2}1\.500 token · 2,1 giây/);
});

test("the waiting line is cleared before anything else and is never written to a file", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const live = screenOn(true);
  live.screen.startThinking();
  t.mock.timers.tick(240);
  live.screen.showText("xong ");
  const count = live.writes.length;
  t.mock.timers.tick(1000);
  assert.equal(live.writes.length, count);
  assert.equal(live.writes.filter((piece) => piece.startsWith("\r\u001b[2K\u001b[1A")).length, 1);
  await live.screen.showEvent(live.event("model_replied", {}));
  assert.match(stripVTControlCharacters(live.writes.slice(-3).join("")), /● xong\n$/);

  const file = screenOn(false);
  file.screen.startThinking();
  assert.deepEqual(file.writes, []);
});

test("shows errors from the core in Vietnamese", () => {
  for (const [error, expected] of [
    ["reached the limit of 40 model calls", "đã gọi AI đủ 40 lần"],
    ["reached the limit of 1800000 ms", "đã chạy quá 30 phút"],
    ["read_file failed 3 times in a row: no such file", '"Đọc file" lỗi 3 lần liên tiếp'],
    ["Error: không còn key nào dùng được. glm#1: lỗi (the model endpoint failed 3 times: no connection)",
      "không còn key nào dùng được. glm#1: lỗi (đã thử 3 lần, không kết nối được)"],
    ["Error: the model endpoint refused the request: HTTP 400, code bad_request", "yêu cầu bị từ chối, HTTP 400, mã bad_request"],
    ["DeadlineExceeded: no answer after 120000 ms", "DeadlineExceeded: không trả lời sau 120 giây"],
    ["Error: the model stream was cut off", "câu trả lời bị đứt giữa chừng"],
  ] as const) assert.equal(vi.explainError(error), expected);
});

test("the English version shows no Vietnamese", async () => {
  const { screen, plain, event } = screenOn(false, en);
  const model = new SwitchModel(new Map([["glm#1", new ScriptedModel([])]]), new UsageMeter(":memory:", new Map([["glm#1", 1000]])), en.keys, () => {});
  const context: CommandContext = { model, credentials: [], memories: [new MemoryFile("no-such-memory.md")], undo: new UndoLog("no-such-folder"), hasWebSearch: true, text: en, confirmation: { isAuto: false } };
  await screen.showEvent(event("tool_finished", { callId: "1", tool: "write_file", outcome: "failed" }));
  screen.showSwitch("glm#1", "deepseek#1", en.keys.troubles["out-of-credit"]);
  await screen.showEnd({ ...DONE, status: "stuck", error: "read_file failed 3 times in a row: no such file" });
  for (const command of ["/help", "/status", "/auto", "/memory", "/undo", "/other"]) screen.line(await runCommand(command, context));
  assert.match(plain(), /● Write file\n {2}└ not run\n {2}! glm#1 is out of credit, switching to deepseek#1/);
  assert.match(plain(), /"Read file" failed 3 times in a row\n\n {2}1,500 tokens · 2\.1s/);
  assert.doesNotMatch(plain() + en.systemPrompt(new Date()), /[À-ÖØ-ỹ]/);
});

test("auto-confirm is switched by its command and automatic approvals still show the whole request", async () => {
  const model = new SwitchModel(new Map([["glm#1", new ScriptedModel([])]]), new UsageMeter(":memory:", new Map()), en.keys, () => {});
  const context: CommandContext = { model, credentials: [], memories: [new MemoryFile("no-such-memory.md")], undo: new UndoLog("no-such-folder"), hasWebSearch: true, text: en, confirmation: { isAuto: false } };
  assert.match(await runCommand("/auto", context), /ON/);
  assert.equal(context.confirmation.isAuto, true);
  assert.match(await runCommand("/auto", context), /OFF/);
  assert.equal(context.confirmation.isAuto, false);

  const { screen, plain } = screenOn(false, en);
  screen.showApproval("Create a.txt\nhello", { isAuto: true });
  assert.match(plain(), /│ Create a\.txt\n {2}│ hello\n {2}└─ approved automatically\n/);
});

test("the language is English unless another known one is chosen", () => {
  assert.equal(textFrom({}), en);
  assert.equal(textFrom({ APP_LANGUAGE: " VI " }), vi);
  assert.throws(() => textFrom({ APP_LANGUAGE: "toString" }), /must be one of: en, vi/);
});

test("an answer appears word by word and the next step waits for all of it", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const { screen, plain, event } = screenOn(true, en);
  screen.showText("one two **three** four");
  assert.doesNotMatch(plain(), /three/);
  let isNextStep = false;
  const shown = screen.showEvent(event("model_replied", {})).then(() => { isNextStep = true; });
  t.mock.timers.tick(60);
  await Promise.resolve();
  assert.equal(isNextStep, false);
  for (let word = 0; word < 5; word += 1) t.mock.timers.tick(60);
  await shown;
  assert.match(plain(), /● one two three four\n$/);
});

test("hurrying shows everything at once and only for this answer", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const { screen, plain, event } = screenOn(true, en);
  screen.showText("one two three ");
  screen.hurryText();
  screen.showText("four five six ");
  assert.match(plain(), /one two three four five six/);
  await screen.showEvent(event("model_replied", {}));
  screen.showText("seven eight nine ");
  assert.doesNotMatch(plain(), /eight/);
});

test("stopping drops the waiting words and says the answer was cut", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const { screen, plain } = screenOn(true, en);
  screen.showText("one two three four ");
  screen.stopText();
  screen.showText("late ");
  await screen.showEnd(DONE);
  assert.doesNotMatch(plain(), /three|late/);
  assert.match(plain(), /× Interrupted/);
});

test("greets by the time of day in both languages", () => {
  assert.deepEqual([8, 14, 21].map((hour) => en.start.welcome(hour).split("!")[0]), ["Good morning", "Good afternoon", "Good evening"]);
  assert.deepEqual([8, 12, 14, 21].map((hour) => vi.start.welcome(hour).split("!")[0]),
    ["Chào buổi sáng", "Chào buổi trưa", "Chào buổi chiều", "Chào buổi tối"]);
});
