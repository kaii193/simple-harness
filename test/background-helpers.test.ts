import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import {
  BackgroundHelpers, type BackgroundHelpersOptions, defineTool, Harness, type InboxMessage, type Model, object, type Reply, Risk, riskPolicy,
  ScriptedModel, type Session, SqliteStore,
} from "../src/index.ts";

const me = { actor: "me" };
const says = (text: string): Reply => ({ text, toolCalls: [], tokens: 10 });
const calls = (...names: [string, Record<string, unknown>][]): Reply =>
  ({ text: "", toolCalls: names.map(([name, args]) => ({ name, arguments: args })), tokens: 10 });
const startTask = (goal: string, may_change = false): [string, Record<string, unknown>] => ["start_task", { goal, may_change }];
const wait: [string, Record<string, unknown>][] = [["wait_for_tasks", {}]];

const byGoal = (answer: (goal: string, step: number) => Reply | Promise<Reply>): Model => ({
  complete: async ({ messages }) => answer(
    messages.find(({ role }) => role === "user")!.content, messages.filter(({ role }) => role === "assistant").length),
});

function helpersIn(t: TestContext, options: Partial<BackgroundHelpersOptions> & Pick<BackgroundHelpersOptions, "model">) {
  const store = options.store ?? new SqliteStore();
  const helpers = new BackgroundHelpers({ tools: [], pollMs: 5, ...options, store });
  t.after(() => helpers.stop());
  return { store, helpers };
}

async function until(isTrue: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!(await isTrue())) {
    if (Date.now() > deadline) throw new Error("it never happened");
    await sleep(5);
  }
}

const inboxIn = (messages: { role: string; content: string }[]) =>
  messages.filter(({ role, content }) => role === "user" && content.startsWith("New messages in your inbox"));
const resultsFor = async (store: SqliteStore | BackgroundHelpersOptions["store"], sessionId: string) =>
  (await store.messagesAfter(sessionId, 0)).filter(({ kind }: InboxMessage) => kind === "result").map(({ text }) => JSON.parse(text));

test("the main agent goes on while helpers work, and each result reaches it once", async (t) => {
  let release = () => {};
  const isReleased = new Promise<void>((resolve) => { release = resolve; });
  const { store, helpers } = helpersIn(t, { model: byGoal(async (goal) => { await isReleased; return says(`${goal} done`); }) });
  helpers.start();
  const look = defineTool({ name: "look", description: "Look.", parameters: object({}), risk: Risk.Read, run: () => { release(); return "seen"; } });
  const model = new ScriptedModel([[startTask("a"), startTask("b")], [["look", {}]], wait, wait, "all done", "bye"]);
  const harness = new Harness({ model, store, inbox: store, tools: [...helpers.tools, look] });
  const result = await harness.run("go", me);
  assert.equal(result.text, "all done");
  await until(async () => (await resultsFor(store, result.sessionId)).length === 2);
  await harness.send(result.sessionId, "thanks", me);
  const delivered = inboxIn(model.requests.at(-1)!.messages).map(({ content }) => content).join();
  assert.equal(delivered.split("a done").length, 2);
  assert.equal(delivered.split("b done").length, 2);
});

test("no more helpers run at once than allowed", async (t) => {
  let running = 0;
  let most = 0;
  const { store, helpers } = helpersIn(t, { maxRunning: 2, model: byGoal(async () => {
    most = Math.max(most, running += 1);
    await sleep(20);
    running -= 1;
    return says("ok");
  }) });
  for (let at = 0; at < 6; at += 1) await store.addTask({ id: `${at}`, sessionId: "chat", actor: "me", goal: "g", writes: false });
  helpers.start();
  await until(async () => (await resultsFor(store, "chat")).length === 6);
  assert.equal(most, 2);
});

test("helpers that may change things take turns, and the others have reading tools only", async (t) => {
  const log: string[] = [];
  const save = defineTool({ name: "save", description: "Save.", parameters: object({}), risk: Risk.Personal, async run() {
    log.push("begin");
    await sleep(20);
    log.push("end");
  } });
  const { store, helpers } = helpersIn(t, {
    tools: [save], policy: riskPolicy({ auto: Risk.Personal }), model: byGoal((_goal, step) => step ? says("ok") : calls(["save", {}])) });
  const add = (id: string, writes: boolean) => store.addTask({ id, sessionId: "chat", actor: "me", goal: "g", writes });
  await add("w1", true);
  await add("w2", true);
  await add("r1", false);
  helpers.start();
  await until(async () => (await resultsFor(store, "chat")).length === 3);
  assert.deepEqual(log, ["begin", "end", "begin", "end"]);
  assert.match(JSON.stringify((await store.load("r1"))!.messages), /there is no tool named save/);
});

test("one helper waits for the person while the others go on, and only a yes of the owner runs the action", async (t) => {
  const saved: string[] = [];
  const save = defineTool({ name: "save", description: "Save.", parameters: object({}), risk: Risk.Sensitive, summary: () => "Save it?", run: () => { saved.push("x"); } });
  const { store, helpers } = helpersIn(t, {
    tools: [save], model: byGoal((goal, step) => goal === "write" && !step ? calls(["save", {}]) : says(`${goal} done`)) });
  helpers.start();
  const model = new ScriptedModel([[startTask("write", true), startTask("read")], wait, wait, "one task needs you"]);
  const result = await new Harness({ model, store, inbox: store, tools: helpers.tools }).run("go", me);
  assert.equal(result.status, "done");
  assert.match(JSON.stringify(model.requests.at(-1)!.messages), /waiting_for_the_person\\":1/);
  assert.deepEqual((await resultsFor(store, result.sessionId)).map(({ answer }) => answer), ["read done"]);
  const [approval] = await helpers.approvals("me");
  assert.deepEqual([approval!.summary, approval!.risk], ["Save it?", Risk.Sensitive]);
  assert.deepEqual(await helpers.approvals("eve"), []);
  assert.equal(await helpers.answer(approval!.id, true, "eve"), false);
  await sleep(30);
  assert.deepEqual(saved, []);
  assert.equal(await helpers.answer(approval!.id, true, "me"), true);
  assert.equal(await helpers.answer(approval!.id, true, "me"), false);
  await until(async () => (await resultsFor(store, result.sessionId)).length === 2);
  assert.deepEqual(saved, ["x"]);
});

test("a no and a late yes run nothing", async (t) => {
  let isSaved = false;
  const save = defineTool({ name: "save", description: "Save.", parameters: object({}), risk: Risk.Sensitive, run: () => { isSaved = true; } });
  const { store, helpers } = helpersIn(t, {
    tools: [save], limits: { approvalTtlMs: 150 }, model: byGoal((_goal, step) => step ? says("not saved") : calls(["save", {}])) });
  for (const id of ["no", "late"]) await store.addTask({ id, sessionId: "chat", actor: "me", goal: id, writes: true });
  helpers.start();
  await until(async () => (await helpers.approvals("me")).length === 1);
  await helpers.answer((await helpers.approvals("me"))[0]!.id, false, "me");
  await until(async () => (await resultsFor(store, "chat")).length === 2);
  assert.equal(isSaved, false);
  assert.match(JSON.stringify((await store.load("no"))!.messages), /the person said no/);
  assert.match(JSON.stringify((await store.load("late"))!.messages), /the approval expired/);
});

test("stopping and starting again goes on without doing the work twice", async (t) => {
  let saves = 0;
  const save = defineTool({ name: "save", description: "Save.", parameters: object({}), risk: Risk.Personal, run: () => { saves += 1; } });
  let isHanging = true;
  const model = byGoal((_goal, step) => {
    if (!step) return calls(["save", {}]);
    return isHanging ? new Promise<Reply>(() => {}) : says("ok");
  });
  const options = { tools: [save], policy: riskPolicy({ auto: Risk.Personal }), model };
  const { store, helpers } = helpersIn(t, options);
  await store.addTask({ id: "task", sessionId: "chat", actor: "me", goal: "g", writes: true });
  helpers.start();
  await until(async () => (await store.load("task"))?.receipts.length === 1);
  await helpers.stop();
  assert.deepEqual((await store.tasksOf("chat")).map(({ state }) => state), ["queued"]);
  isHanging = false;
  helpersIn(t, { ...options, store }).helpers.start();
  await until(async () => (await resultsFor(store, "chat")).length === 1);
  assert.equal(saves, 1);
});

test("when the process dies during a write, another one takes the task over and does not write again", async (t) => {
  const folder = mkdtempSync(join(tmpdir(), "background-"));
  const [db, log] = [join(folder, "a.db"), join(folder, "log.txt")];
  const store = new SqliteStore(db);
  t.after(() => {
    store.close();
    rmSync(folder, { recursive: true, force: true });
  });
  assert.equal(spawnSync(process.execPath, [join(import.meta.dirname, "background-child.ts"), db, log]).status, 9);
  const save = defineTool({ name: "save", description: "Save.", parameters: object({}), risk: Risk.Personal, run: () => { throw new Error("written twice"); } });
  const helpers = new BackgroundHelpers({ store, tools: [save], model: new ScriptedModel(["it is unclear"]), pollMs: 5 });
  helpers.start();
  await until(async () => (await resultsFor(store, "chat")).length === 1);
  await helpers.stop();
  assert.equal(readFileSync(log, "utf8"), "saved\n");
  assert.equal((await resultsFor(store, "chat"))[0].receipts[0].outcome, "unknown");
});

test("a task that keeps killing its worker is given up and reported", async (t) => {
  const { store, helpers } = helpersIn(t, { model: byGoal(() => says("never")) });
  await store.addTask({ id: "task", sessionId: "chat", actor: "me", goal: "g", writes: false });
  for (let at = 0; at < 3; at += 1) {
    await store.claimTask(`dead ${at}`, 1);
    await sleep(5);
  }
  helpers.start();
  await until(async () => (await resultsFor(store, "chat")).length === 1);
  assert.deepEqual(await resultsFor(store, "chat"), [{ answer: "", complete: false, problem: "the helper stopped unexpectedly 3 times" }]);
});

test("a message is not lost or repeated when the main process fails before it saves", async () => {
  class FailingStore extends SqliteStore {
    isDown = false;
    override async save(session: Session): Promise<void> {
      if (this.isDown) throw new Error("crash");
      return super.save(session);
    }
  }
  const store = new FailingStore();
  const model = new ScriptedModel(["hello", () => { store.isDown = true; return says("lost"); }, "again", "last"]);
  const harness = new Harness({ model, store, inbox: store });
  const { sessionId } = await harness.run("hi", me);
  await store.post({ id: "m", sessionId, from: "t", kind: "result", text: "news" });
  await assert.rejects(harness.send(sessionId, "more", me), /crash/);
  store.isDown = false;
  await harness.send(sessionId, "more", me);
  assert.equal(inboxIn(model.requests.at(-1)!.messages).length, 1);
  await harness.send(sessionId, "end", me);
  assert.equal(inboxIn(model.requests.at(-1)!.messages).length, 1);
});

test("the main agent and its helper can write to each other, but not to tasks of another conversation", async (t) => {
  const seen: string[] = [];
  const { store, helpers } = helpersIn(t, { model: { complete: async ({ messages }) => {
    const step = messages.filter(({ role }) => role === "assistant").length;
    if (!step) return calls(["tell_main", { text: "which one?" }]);
    await until(async () => (await store.messagesAfter((await store.tasksOf(sessionId))[0]!.id, 0)).length > 0 || step > 1);
    seen.push(...inboxIn(messages).map(({ content }) => content));
    return step === 1 ? calls(["tell_main", { text: "thanks" }]) : says("ok");
  } } });
  const sessionId = "chat";
  helpers.start();
  const model = new ScriptedModel([[startTask("choose")], wait, [["tell_task", { task_id: "chat:call_1", text: "the blue one" }], ["tell_task", { task_id: "foreign", text: "x" }]], "end"]);
  await store.addTask({ id: "foreign", sessionId: "other", actor: "eve", goal: "g", writes: false });
  const run = await new Harness({ model, store, inbox: store, tools: helpers.tools }).run("go", { ...me, sessionId });
  assert.equal(run.status, "done");
  assert.match(JSON.stringify(model.requests[2]!.messages), /which one\?/);
  assert.match(JSON.stringify(model.requests[3]!.messages), /no such task/);
  await until(() => seen.some((content) => content.includes("the blue one") && content.includes("main agent")));
});

test("a conversation cannot start more tasks than allowed", async (t) => {
  const { store, helpers } = helpersIn(t, { maxTasksPerSession: 1, model: byGoal(() => says("ok")) });
  const model = new ScriptedModel([[startTask("a")], [startTask("b")], "end"]);
  const { sessionId } = await new Harness({ model, store, inbox: store, tools: helpers.tools }).run("go", me);
  assert.equal((await store.tasksOf(sessionId)).length, 1);
  assert.match(JSON.stringify(model.requests.at(-1)!.messages), /already used its 1 tasks/);
});
