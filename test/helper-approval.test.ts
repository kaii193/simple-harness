import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { defineTool, Harness, object, Risk, ScriptedModel, type Session, SqliteStore, type Store, subagentTool, type Tool } from "../src/index.ts";

const me = { actor: "me" };
const go = [["helper", { task: "save it" }]] as [string, Record<string, unknown>][];
const save = [["save", { text: "hi" }]] as [string, Record<string, unknown>][];

function saver(risk: Risk = Risk.Sensitive, onSave: () => void = () => {}) {
  const saved: string[] = [];
  const tool = defineTool({
    name: "save", description: "Save.", parameters: object({ text: { type: "string" } }, ["text"]), risk, summary: ({ text }) => `Save ${text}?`,
    run({ text }) {
      saved.push(text);
      onSave();
      return { saved: text };
    },
  });
  return { saved, tool };
}

const helperWith = (model: ScriptedModel, tools: Tool[], store: Store, name = "helper") =>
  subagentTool({ name, description: "Helps.", model, tools, store });
const lastContent = (model: ScriptedModel) => model.requests.at(-1)!.messages.at(-1)!.content;

function waitingSetup(childReplies: ConstructorParameters<typeof ScriptedModel>[0], parentReplies: ConstructorParameters<typeof ScriptedModel>[0] = [go, "done"], risk?: Risk) {
  const { saved, tool } = saver(risk);
  const child = new ScriptedModel(childReplies);
  const parent = new ScriptedModel(parentReplies);
  const harness = new Harness({ model: parent, tools: [helperWith(child, [tool], new SqliteStore())] });
  return { saved, child, parent, harness };
}

test("a helper asks the person through the main session, and a yes runs the action once", async () => {
  const { saved, parent, harness } = waitingSetup([save, "saved it"]);
  const asked = await harness.run("go", me);
  assert.equal(asked.status, "waiting");
  assert.deepEqual([asked.approval!.tool, asked.approval!.risk, asked.approval!.summary], ["save", Risk.Sensitive, "Save hi?"]);
  assert.deepEqual(saved, []);
  const result = await harness.answer(asked.sessionId, asked.approval!.id, true, me);
  assert.equal(result.status, "done");
  assert.equal(result.approval, null);
  assert.deepEqual(saved, ["hi"]);
  const report = { answer: "saved it", complete: true, receipts: [{ tool: "save", outcome: "done", result: { saved: "hi" } }] };
  assert.deepEqual(JSON.parse(lastContent(parent)).result, report);
  assert.deepEqual(result.receipts.map(({ tool, outcome, result }) => ({ tool, outcome, result })), [{ tool: "helper", outcome: "done", result: report }]);
});

test("a no reaches the helper and nothing is done", async () => {
  const { saved, child, harness } = waitingSetup([save, "not saved"]);
  const asked = await harness.run("go", me);
  const result = await harness.answer(asked.sessionId, asked.approval!.id, false, me);
  assert.equal(result.status, "done");
  assert.deepEqual(saved, []);
  assert.match(lastContent(child), /the person said no/);
});

test("only the owner can answer, only the shown approval, and only once", async () => {
  const { saved, harness } = waitingSetup([save, "saved it"]);
  const { sessionId, approval } = await harness.run("go", me);
  await assert.rejects(harness.answer(sessionId, approval!.id, true, { actor: "eve" }), /no such session/);
  await assert.rejects(harness.answer(sessionId, `${sessionId}:call_1`, true, me), /not waiting for this approval/);
  assert.equal((await harness.resume(sessionId, me)).approval!.id, approval!.id);
  assert.deepEqual(saved, []);
  await harness.answer(sessionId, approval!.id, true, me);
  await assert.rejects(harness.answer(sessionId, approval!.id, true, me), /not waiting for this approval/);
  assert.deepEqual(saved, ["hi"]);
});

test("each action of a helper is asked about on its own", async () => {
  const { saved, harness } = waitingSetup([save, save, "saved one"]);
  const first = await harness.run("go", me);
  const second = await harness.answer(first.sessionId, first.approval!.id, true, me);
  assert.equal(second.status, "waiting");
  assert.notEqual(second.approval!.id, first.approval!.id);
  const result = await harness.answer(second.sessionId, second.approval!.id, false, me);
  assert.equal(result.status, "done");
  assert.deepEqual(saved, ["hi"]);
});

test("two helpers in one reply take turns", async () => {
  const { saved, harness } = waitingSetup([save, "one", save, "two"], [[...go, ...go], "done"]);
  let result = await harness.run("go", me);
  let questions = 0;
  while (result.approval) {
    questions += 1;
    result = await harness.answer(result.sessionId, result.approval.id, true, me);
  }
  assert.equal(result.status, "done");
  assert.equal(questions, 2);
  assert.deepEqual(saved, ["hi", "hi"]);
});

test("a new message drops the question of the helper", async () => {
  const { saved, harness } = waitingSetup([save, "saved it"], [go, "fine"]);
  const asked = await harness.run("go", me);
  const result = await harness.send(asked.sessionId, "never mind", me);
  assert.equal(result.status, "done");
  assert.equal(result.receipts[0]!.outcome, "unknown");
  await assert.rejects(harness.answer(asked.sessionId, asked.approval!.id, true, me), /not waiting for this approval/);
  assert.deepEqual(saved, []);
});

test("the default policy still refuses what no agent may do", async () => {
  const { saved, child, harness } = waitingSetup([save, "refused"], undefined, Risk.Irreversible);
  assert.equal((await harness.run("go", me)).status, "done");
  assert.deepEqual(saved, []);
  assert.match(lastContent(child), /not allowed/);
});

test("the question survives a restart, and the helper goes on where it stopped", async (t) => {
  const folder = mkdtempSync(join(tmpdir(), "helper-"));
  const opened: SqliteStore[] = [];
  const open = (name: string) => {
    const store = new SqliteStore(join(folder, name));
    opened.push(store);
    return store;
  };
  t.after(() => {
    opened.forEach((store) => store.close());
    rmSync(folder, { recursive: true });
  });
  const { saved, tool } = saver();
  const start = (parent: ScriptedModel, child: ScriptedModel) =>
    new Harness({ model: parent, store: open("main.db"), tools: [helperWith(child, [tool], open("helpers.db"))] });
  const asked = await start(new ScriptedModel([go]), new ScriptedModel([save])).run("go", me);
  const child = new ScriptedModel(["saved it"]);
  const result = await start(new ScriptedModel(["done"]), child).answer(asked.sessionId, asked.approval!.id, true, me);
  assert.equal(result.status, "done");
  assert.deepEqual(saved, ["hi"]);
  assert.equal(child.requests.length, 1);
});

test("a crash after the helper acted does not make it act again", async () => {
  class CrashingStore extends SqliteStore {
    isDown = false;
    override async save(session: Session): Promise<void> {
      if (this.isDown) throw new Error("crash");
      return super.save(session);
    }
  }
  const store = new CrashingStore();
  const { saved, tool } = saver(Risk.Sensitive, () => { store.isDown = true; });
  const helper = helperWith(new ScriptedModel([save, "saved it"]), [tool], new SqliteStore());
  const harness = new Harness({ model: new ScriptedModel([go, "done"]), store, tools: [helper] });
  const asked = await harness.run("go", me);
  await assert.rejects(harness.answer(asked.sessionId, asked.approval!.id, true, me), /crash/);
  store.isDown = false;
  const result = await harness.resume(asked.sessionId, me);
  assert.equal(result.status, "done");
  assert.deepEqual(saved, ["hi"]);
});

test("stopping a helper that already acted never claims that nothing happened", async () => {
  const stop = new AbortController();
  const { tool } = saver(Risk.Sensitive, () => stop.abort());
  const helper = helperWith(new ScriptedModel([save, "saved it"]), [tool], new SqliteStore());
  const harness = new Harness({ model: new ScriptedModel([go, "done"]), tools: [helper] });
  const asked = await harness.run("go", me);
  const result = await harness.answer(asked.sessionId, asked.approval!.id, true, { ...me, signal: stop.signal });
  assert.equal(result.status, "cancelled");
  assert.equal(result.receipts[0]!.outcome, "unknown");
});

test("a helper of a helper can ask too", async () => {
  const { saved, tool } = saver();
  const inner = helperWith(new ScriptedModel([save, "saved it"]), [tool], new SqliteStore(), "inner");
  const outer = helperWith(new ScriptedModel([[["inner", { task: "save" }]], "passed on"]), [inner], new SqliteStore());
  const harness = new Harness({ model: new ScriptedModel([go, "done"]), tools: [outer] });
  const asked = await harness.run("go", me);
  assert.equal(asked.approval!.tool, "save");
  assert.equal((await harness.answer(asked.sessionId, asked.approval!.id, true, me)).status, "done");
  assert.deepEqual(saved, ["hi"]);
});

test("a yes that comes too late runs nothing", async () => {
  const { saved, tool } = saver();
  const child = new ScriptedModel([save, "too late"]);
  const helper = subagentTool({ name: "helper", description: "Helps.", model: child, tools: [tool], store: new SqliteStore(), limits: { approvalTtlMs: 1 } });
  const harness = new Harness({ model: new ScriptedModel([go, "done"]), tools: [helper] });
  const asked = await harness.run("go", me);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal((await harness.answer(asked.sessionId, asked.approval!.id, true, me)).status, "done");
  assert.deepEqual(saved, []);
  assert.match(lastContent(child), /the approval expired/);
});
