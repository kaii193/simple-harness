import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import {
  Conflict, defineTool, Harness, type HarnessOptions, object, Risk, riskPolicy, ScriptedModel, SqliteStore, type Tool,
} from "../src/index.ts";

const an = { actor: "an" };
const PAY: [string, Record<string, unknown>][] = [["pay", {}]];
const policy = riskPolicy({ auto: Risk.Personal });

function payTool(run: Tool["run"], options: Partial<Tool> = {}): Tool {
  return { ...defineTool({ name: "pay", description: "", parameters: object({}), risk: Risk.Personal, run }), ...options };
}

function make(steps: ConstructorParameters<typeof ScriptedModel>[0], options: Partial<HarnessOptions>) {
  return new Harness({ model: new ScriptedModel(steps), policy, ...options });
}

function approvedButNotRun() {
  let runs = 0;
  let isLogDown = false;
  const harness = make([PAY, "end"], {
    tools: [payTool(() => { runs += 1; }, { risk: Risk.Sensitive })],
    sinks: [({ kind }) => { if (isLogDown && kind === "approval_answered") throw new Error("log down"); }],
  });
  const start = async () => {
    const waiting = await harness.run("go", an);
    isLogDown = true;
    await assert.rejects(harness.answer(waiting.sessionId, waiting.approval!.id, true, an), /log down/);
    isLogDown = false;
    return { sessionId: waiting.sessionId, approval: waiting.approval!.id };
  };
  return { harness, start, countRuns: () => runs };
}

test("a no after an approval that has not run yet stops the action", async () => {
  const { harness, start, countRuns } = approvedButNotRun();
  const { sessionId, approval } = await start();
  const result = await harness.answer(sessionId, approval, false, an);
  assert.equal(countRuns(), 0);
  assert.match(String(result.receipts[0]?.result), /the person said no/);
});

test("a yes repeated after a failure runs the action once", async () => {
  const { harness, start, countRuns } = approvedButNotRun();
  const { sessionId, approval } = await start();
  assert.equal((await harness.answer(sessionId, approval, true, an)).status, "done");
  assert.equal(countRuns(), 1);
});

test("a yes cannot undo a no", async () => {
  const store = new SqliteStore();
  await store.requestApproval({ id: "a", sessionId: "s", actor: "an", tool: "pay", args: {}, summary: "", ttlMs: 1000 });
  assert.equal(await store.decideApproval("a", "an", false), true);
  assert.equal(await store.decideApproval("a", "an", true), false);
  assert.equal((await store.approval("a"))?.state, "rejected");
});

for (const [change, tools] of [
  ["removed", []],
  ["given a stricter schema", [payTool(() => "again", { parameters: object({ to: { type: "string" } }, ["to"]) })]],
] as const) {
  test(`an interrupted write is unknown when its tool was ${change}`, async () => {
    const store = new SqliteStore();
    const crashing = make([PAY], { store, tools: [payTool(() => "paid")] });
    const { sessionId } = await crashing.run("go", an);
    const session = (await store.load(sessionId))!;
    const call = { id: "call_9", name: "pay", arguments: {} };
    session.messages.push({ role: "assistant", content: "", toolCalls: [call] });
    await store.save({ ...session, status: "running", pending: [call], startedCall: call.id });

    const result = await make(["end"], { store, tools }).resume(sessionId, an);
    assert.equal(result.status, "done");
    assert.deepEqual(result.receipts.at(-1),
      { callId: "call_9", tool: "pay", outcome: "unknown", result: "interrupted before the result was saved" });
  });
}

for (const idempotent of [false, true]) {
  test(`a session that is still running cannot be taken over (idempotent: ${idempotent})`, async () => {
    const store = new SqliteStore();
    let runs = 0;
    const tools = [payTool(async () => { runs += 1; await sleep(150); return "paid"; }, { idempotent })];
    const limits = { leaseMs: 60 };
    const first = make([PAY, "first"], { store, tools, limits }).run("go", { ...an, sessionId: "s" });
    await sleep(100);
    const second = make([PAY, "second"], { store, tools, limits });
    await assert.rejects(second.resume("s", an), Conflict);
    await assert.rejects(second.send("s", "hello", an), Conflict);
    const result = await first;
    assert.equal(runs, 1);
    assert.deepEqual([result.status, result.text, result.receipts[0]?.outcome], ["done", "first", "done"]);
    assert.equal((await second.send("s", "next", an)).text, "second");
  });
}

test("a run that lost its session stops its tool and saves nothing more", async () => {
  let now = 0;
  const store = new SqliteStore(":memory:", () => now);
  const signals: AbortSignal[] = [];
  const tools = [payTool((_args, { signal }) => { signals.push(signal); return new Promise(() => {}); })];
  const limits = { leaseMs: 60 };
  const first = make([PAY], { store, tools, limits }).run("go", { ...an, sessionId: "s" });
  const firstStops = assert.rejects(first, Conflict);
  await sleep(5);
  now += 1000;
  const second = await make([() => sleep(50).then(() => ({ text: "second", toolCalls: [], tokens: 1 }))], { store, tools, limits })
    .resume("s", an);
  await firstStops;
  assert.equal(signals[0]?.aborted, true);
  assert.equal(second.text, "second");
  assert.deepEqual(second.receipts.map(({ outcome }) => outcome), ["unknown"]);
  assert.equal((await store.load("s"))?.status, "done");
});

test("a lease belongs to one owner until it ends or is released", async () => {
  let now = 0;
  const store = new SqliteStore(":memory:", () => now);
  assert.equal(await store.acquireLease("s", "a", 100), true);
  assert.equal(await store.acquireLease("s", "b", 100), false);
  now = 90;
  assert.equal(await store.acquireLease("s", "a", 100), true);
  now = 180;
  assert.equal(await store.acquireLease("s", "b", 100), false);
  await store.releaseLease("s", "b");
  assert.equal(await store.acquireLease("s", "b", 100), false);
  await store.releaseLease("s", "a");
  assert.equal(await store.acquireLease("s", "b", 100), true);
  now = 280;
  assert.equal(await store.acquireLease("s", "a", 100), true);
});
