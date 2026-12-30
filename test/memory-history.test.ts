import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { Harness, jsonlSink, ScriptedModel, SqliteStore } from "../src/index.ts";
import { askAboutRisks } from "../app/approval/approval-mode.ts";
import { pastChats } from "../app/history/chats.ts";
import { MAX_MEMORY_CHARS, MemoryFile } from "../app/memory/memory-file.ts";
import { RememberedNotes } from "../app/memory/remembered-notes.ts";
import { en } from "../app/text/en.ts";
import { historyTools } from "../app/tools/history.ts";
import { memoryTools } from "../app/tools/memory.ts";

const me = { actor: "me" };

function folder(t: TestContext): string {
  const path = mkdtempSync(join(tmpdir(), "memory-"));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

test("a note is saved only after a yes and reaches the next chat", async (t) => {
  const memory = new MemoryFile(join(folder(t), "MEMORY.md"));
  const learned = new MemoryFile(`${memory.path}.learned`);
  const harness = (model: ScriptedModel) => new Harness({ policy: askAboutRisks,
    model, tools: memoryTools(memory, learned, en), context: new RememberedNotes(memory, learned).context, system: "S",
  });
  const askThenAnswer = () => new ScriptedModel([[["remember", { note: " likes\n short   answers " }]], "ok"]);

  const refusing = harness(askThenAnswer());
  const asked = await refusing.run("remember it", me);
  assert.match(asked.approval!.summary, /1 \+ likes short answers$/);
  await refusing.answer(asked.sessionId, asked.approval!.id, false, me);
  assert.equal(existsSync(memory.path), false);

  const accepting = harness(askThenAnswer());
  const waiting = await accepting.run("remember it", me);
  await accepting.answer(waiting.sessionId, waiting.approval!.id, true, me);
  assert.equal(readFileSync(memory.path, "utf8"), "- likes short answers\n");

  const nextChat = new ScriptedModel(["ok"]);
  await harness(nextChat).run("hello", me);
  assert.match(nextChat.requests[0]!.messages[0]!.content, /<memory>\n- likes short answers\n<\/memory>/);
});

test("forgetting removes one note and keeps what the user wrote", (t) => {
  const memory = new MemoryFile(join(folder(t), "MEMORY.md"));
  writeFileSync(memory.path, "\ufeff# About me\r\n- one\r\n- two\r\nfree text");
  memory.add("three");
  memory.add("three");
  memory.remove("one");
  assert.equal(memory.text(), "# About me\r\n- two\r\nfree text\n- three\n");
  assert.deepEqual(memory.notes(), ["two", "three"]);
  assert.throws(() => memory.remove("missing"), /no such note/);
});

test("the memory cannot grow without a limit", (t) => {
  const memory = new MemoryFile(join(folder(t), "MEMORY.md"));
  writeFileSync(memory.path, "x".repeat(MAX_MEMORY_CHARS + 10));
  assert.throws(() => memory.add("more"), /memory is full/);
  const [rules] = new RememberedNotes(memory, new MemoryFile("no-such-memory.md")).context("S", [{ role: "user", content: "hi" }]);
  assert.match(rules!.content, /too long and was left out/);
  assert.ok(rules!.content.length < MAX_MEMORY_CHARS + 1_000);
});

test("lists earlier chats of this person, newest use first, and continues one with its history", async (t) => {
  const root = folder(t);
  const log = join(root, "log.jsonl");
  const store = new SqliteStore();
  t.after(() => store.close());
  const model = new ScriptedModel(["answer A", "answer B", "other", "answer A2"]);
  const harness = new Harness({ model, store, sinks: [jsonlSink(log)] });
  const first = await harness.run("question A\nmore", me);
  await harness.run("question B", me);
  await harness.run("secret", { actor: "someone else" });
  appendFileSync(log, `not json\n${JSON.stringify({ at: "2999-01-01T00:00:00Z", sessionId: first.sessionId })}\n`);

  const chats = await pastChats(store, log, "me");
  assert.deepEqual(chats.map(({ title }) => title), ["question A", "question B"]);
  assert.equal(chats[0]!.lastAnswer, "answer A");

  await harness.send(chats[0]!.sessionId, "again", me);
  const sent = model.requests.at(-1)!.messages.map(({ content }) => content);
  assert.deepEqual(sent.slice(-3), ["question A\nmore", "answer A", "again"]);
  const [again] = await pastChats(store, join(root, "missing"), "me");
  assert.equal(again!.lastUsed, null);
});

test("the AI can look up earlier chats of this person but not the current one", async (t) => {
  const log = join(folder(t), "log.jsonl");
  const store = new SqliteStore();
  t.after(() => store.close());
  const model = new ScriptedModel(["Bong is fine", "hidden", [["recent_chats", {}]], "done"]);
  const harness = new Harness({ model, store, sinks: [jsonlSink(log)], tools: historyTools(() => pastChats(store, log, "me"), en) });
  await harness.run("how is my dog", me);
  await harness.run("secret", { actor: "someone else" });
  await harness.run("what did I ask last time", me);
  const found = JSON.parse(model.requests.at(-1)!.messages.at(-1)!.content);
  assert.deepEqual(found.result.chats.map(({ questions, lastAnswer }: { questions: string[]; lastAnswer: string }) => [questions, lastAnswer]),
    [[["how is my dog"], "Bong is fine"]]);
});

test("a note added during a chat goes at the end and leaves the start of the prompt alone", (t) => {
  const root = folder(t);
  const memory = new MemoryFile(join(root, "MEMORY.md"));
  const learned = new MemoryFile(join(root, "LEARNED.md"));
  memory.add("likes tea");
  const notes = new RememberedNotes(memory, learned);
  const question = { role: "user", content: "hi" } as const;
  const before = notes.context("S", [question]);
  learned.add("is a nurse");
  const after = notes.context("S", [question]);
  assert.deepEqual(after.slice(0, before.length), before);
  assert.match(after.at(-1)!.content, /replace the ones at the start[^]*likes tea[^]*is a nurse/);
  notes.startChat();
  assert.equal(notes.context("S", [question]).length, before.length);
  memory.remove("likes tea");
  learned.remove("is a nurse");
  assert.match(notes.context("S", [question]).at(-1)!.content, /There are no notes/);
});
