import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { ModelError, ScriptedModel } from "../src/index.ts";
import type { PastChat } from "../app/history/chats.ts";
import { Learner } from "../app/memory/learner.ts";
import { MemoryFile } from "../app/memory/memory-file.ts";
import { SwitchModel } from "../app/models/switch-model.ts";
import { UsageMeter } from "../app/quota/usage-meter.ts";
import { en } from "../app/text/en.ts";

const chat = (sessionId: string, ...questions: string[]): PastChat =>
  ({ sessionId, title: "", questions, lastUsed: null, lastAnswer: "ANSWER FROM A WEB PAGE" });
const lesson = (add: unknown, remove: unknown = []) => JSON.stringify({ add, remove });

function setUp(t: TestContext, chats: PastChat[], replies: ConstructorParameters<typeof ScriptedModel>[0]) {
  const root = mkdtempSync(join(tmpdir(), "learner-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const model = new ScriptedModel(replies);
  const memory = new MemoryFile(join(root, "MEMORY.md"));
  const learned = new MemoryFile(join(root, "LEARNED.md"));
  const learner = new Learner({
    chats: async () => chats, ask: (request) => model.complete(request), memory, learned, progressPath: join(root, "learned.json"),
  });
  return { learner, model, memory, learned, sent: () => model.requests.at(-1)!.messages[1]!.content };
}

test("learns from new messages of the user only, and reads each one once", async (t) => {
  const chats = [chat("a", "I am a nurse")];
  const { learner, model, learned, memory, sent } = setUp(t, chats, [`\`\`\`json\n${lesson(["Works as a nurse"])}\n\`\`\``, lesson([])]);
  assert.deepEqual(await learner.learn(), { added: ["Works as a nurse"], removed: [] });
  assert.deepEqual(learned.notes(), ["Works as a nurse"]);
  assert.equal(existsSync(memory.path), false);
  assert.match(sent(), /I am a nurse/);
  assert.doesNotMatch(sent(), /WEB PAGE/);

  await learner.learn();
  assert.equal(model.requests.length, 1);
  chats[0] = chat("a", "I am a nurse", "what is rain");
  await learner.learn();
  assert.match(sent(), /\["what is rain"\]/);
});

test("never saves sensitive, known, long or malformed notes", async (t) => {
  const { learner, memory, learned } = setUp(t, [chat("a", "x")], [lesson([
    "Password is hunter2", "Mật khẩu là 123", "Phone 0901234567", "Uses abcdefghijklmnopqrstuvwxyz", "Likes tea",
    "z".repeat(300), 7, "Likes\u001b[2J cats", "Likes\u001b[2J cats",
  ])]);
  memory.add("Likes tea");
  await learner.learn();
  assert.deepEqual(learned.notes(), ["Likes?[2J cats"]);
});

test("removes only its own outdated notes", async (t) => {
  const { learner, memory, learned } = setUp(t, [chat("a", "I moved to Hue")], [lesson(["Lives in Hue"], ["Lives in Hanoi", "Written by me"])]);
  memory.add("Written by me");
  learned.add("Lives in Hanoi");
  assert.deepEqual(await learner.learn(), { added: ["Lives in Hue"], removed: ["Lives in Hanoi"] });
  assert.deepEqual([memory.notes(), learned.notes()], [["Written by me"], ["Lives in Hue"]]);
});

test("tries again after a failed call, but not after an unusable answer", async (t) => {
  const { learner, model, learned } = setUp(t, [chat("a", "x")], [() => { throw new ModelError("no connection"); }, "sorry", lesson(["never"])]);
  await assert.rejects(learner.learn(), /no connection/);
  assert.deepEqual(await learner.learn(), { added: [], removed: [] });
  await learner.learn();
  assert.equal(model.requests.length, 2);
  assert.deepEqual(learned.notes(), []);
});

test("background questions count against the daily limit and never switch keys", async () => {
  const meter = new UsageMeter(":memory:", new Map([["a#1", 10]]));
  const other = new ScriptedModel(["other"]);
  const model = new SwitchModel(new Map([["a#1", new ScriptedModel(["one"])], ["b#1", other]]), meter, en.keys, () => assert.fail("switched"));
  const request = { messages: [], tools: [], signal: new AbortController().signal };
  assert.equal((await model.askQuietly(request))?.text, "one");
  assert.equal(await model.askQuietly(request), null);
  assert.equal(model.current, "a#1");
  assert.equal(other.requests.length, 0);
});
