import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import {
  Conflict, defineTool, evaluate, Harness, type HarnessOptions, jsonlSink, type Message, object, recentWindow, Risk,
  riskPolicy, ScriptedModel, SqliteStore, type Tool, type ToolContext, ToolError, validate, type Verdict,
} from "../src/index.ts";

const an = { actor: "an" };
const auto = riskPolicy({ auto: Risk.Personal });
type Seen = { args: { text: string }; context: ToolContext }[];

function act(seen: Seen, options: Partial<Tool> & { fails?: Error } = {}): Tool {
  const { fails, ...rest } = options;
  return {
    ...defineTool({
      name: "act", description: "Do it.", parameters: object({ text: { type: "string" } }, ["text"]), risk: Risk.Read,
      run(args, context) {
        seen.push({ args, context });
        if (fails) throw fails;
        return { echo: args.text };
      },
    }),
    ...rest,
  };
}

const ACT: [string, Record<string, unknown>][] = [["act", { text: "a" }]];
const make = (steps: ConstructorParameters<typeof ScriptedModel>[0], options: Partial<HarnessOptions> = {}) => {
  const model = new ScriptedModel(steps);
  return { model, harness: new Harness({ model, ...options }) };
};
const lastSeen = (model: ScriptedModel) => model.requests.at(-1)!.messages.at(-1)!.content;

function folder(t: TestContext): string {
  const path = mkdtempSync(join(tmpdir(), "harness-"));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

test("a tool result reaches the model and the run finishes", async () => {
  const seen: Seen = [];
  const { model, harness } = make([ACT, "finished"], { tools: [act(seen)] });
  const result = await harness.run("go", an);
  assert.equal(result.status, "done");
  assert.equal(result.text, "finished");
  assert.equal(seen.length, 1);
  assert.deepEqual(JSON.parse(lastSeen(model)), { outcome: "done", result: { echo: "a" } });
});

test("bad calls are answered, not run", async () => {
  const bad: [string, Record<string, unknown>][] = [
    ["nope", {}], ["act", {}], ["act", { text: 1 }], ["act", { text: "a", extra: 1 }],
    ["act", JSON.parse('{"text": "a", "__proto__": {}}')],
  ];
  for (const call of bad) {
    const seen: Seen = [];
    const { model, harness } = make([[call], "ok"], { tools: [act(seen)] });
    assert.equal((await harness.run("go", an)).status, "done");
    assert.equal(JSON.parse(lastSeen(model)).outcome, "failed");
    assert.equal(seen.length, 0);
  }
});

test("schema checks nested values", () => {
  const schema = object({
    kind: { type: "string", enum: ["a", "b"] },
    items: { type: "array", maxItems: 2, items: object({ n: { type: "integer", minimum: 1 } }, ["n"]) },
  }, ["kind"]);
  assert.equal(validate({ kind: "a", items: [{ n: 1 }] }, schema), null);
  assert.match(validate({ kind: "c" }, schema)!, /one of a, b/);
  assert.match(validate({ kind: "a", items: [{ n: 0 }] }, schema)!, /items\[0\]\.n must be at least 1/);
  assert.match(validate({ kind: "a", items: [{ n: 1.5 }] }, schema)!, /whole number/);
  assert.match(validate({ kind: "a", items: [{ n: NaN }] }, schema)!, /must be a number/);
});

test("a sensitive write waits, then runs exactly once after approval", async () => {
  const seen: Seen = [];
  const tool = act(seen, { risk: Risk.Sensitive, summary: (args) => `Send "${args.text}"?` });
  const { harness } = make([ACT, "sent"], { tools: [tool] });
  const waiting = await harness.run("go", an);
  assert.equal(waiting.status, "waiting");
  assert.equal(waiting.approval?.summary, 'Send "a"?');
  assert.equal((await harness.resume(waiting.sessionId, an)).status, "waiting");
  assert.equal(seen.length, 0);

  const result = await harness.answer(waiting.sessionId, waiting.approval!.id, true, an);
  assert.equal(result.status, "done");
  assert.equal(result.receipts[0]?.outcome, "done");
  await assert.rejects(harness.answer(waiting.sessionId, waiting.approval!.id, true, an));
  assert.equal(seen.length, 1);
});

test("rejected, expired and foreign approvals never run", async () => {
  const seen: Seen = [];
  let now = 1000;
  const { harness } = make([ACT, "ok", ACT, "ok"], {
    tools: [act(seen, { risk: Risk.Sensitive })], store: new SqliteStore(":memory:", () => now) });
  const first = await harness.run("go", an);
  await assert.rejects(harness.answer(first.sessionId, first.approval!.id, true, { actor: "binh" }));
  assert.equal((await harness.answer(first.sessionId, first.approval!.id, false, an)).status, "done");
  const second = await harness.run("go", an);
  now += 60 * 60_000;
  const late = await harness.answer(second.sessionId, second.approval!.id, true, an);
  assert.match(String(late.receipts[0]?.result), /expired/);
  assert.equal(seen.length, 0);
});

test("an approval is bound to the exact arguments and used once", async () => {
  const store = new SqliteStore();
  const { harness } = make([ACT], { tools: [act([], { risk: Risk.Sensitive })], store });
  const { id } = (await harness.run("go", an)).approval!;
  assert.equal(await store.useApproval(id, "an", "act", { text: "a" }), false);
  assert.equal(await store.decideApproval(id, "an", true), true);
  assert.equal(await store.useApproval(id, "an", "act", { text: "b" }), false);
  assert.equal(await store.useApproval(id, "an", "act", { text: "a" }), true);
  assert.equal(await store.useApproval(id, "an", "act", { text: "a" }), false);
});

test("irreversible actions, a broken policy and a broken risk are all refused", async () => {
  const boom = () => { throw new Error("boom"); };
  for (const options of [
    { risk: Risk.Irreversible, policy: riskPolicy() }, { risk: Risk.Read, policy: boom },
    { risk: boom, policy: riskPolicy() },
  ]) {
    const seen: Seen = [];
    const { model, harness } = make([ACT, "ok"], { tools: [act(seen, { risk: options.risk })], policy: options.policy });
    await harness.run("go", an);
    assert.match(lastSeen(model), /not allowed/);
    assert.equal(seen.length, 0);
  }
});

for (const [idempotent, runs, outcome] of [[false, 1, "unknown"], [true, 2, "done"]] as const) {
  test(`the process dies during a write (idempotent: ${idempotent})`, async (t) => {
    const path = folder(t);
    const [db, log] = [join(path, "s.db"), join(path, "log")];
    const child = spawnSync(process.execPath, [join(import.meta.dirname, "crash-child.ts"), db, log, String(idempotent)]);
    assert.equal(child.status, 9, String(child.stderr));

    const pay = defineTool({
      name: "pay", description: "", parameters: object({}), risk: Risk.Personal, idempotent,
      run: (_args, context) => appendFileSync(log, `${context.idempotencyKey}\n`),
    });
    const store = new SqliteStore(db);
    const result = await make(["ok"], { tools: [pay], policy: auto, store }).harness.resume("s", an);
    store.close();
    assert.equal(result.status, "done");
    assert.equal(result.receipts[0]?.outcome, outcome);
    const keys = readFileSync(log, "utf8").trim().split("\n");
    assert.equal(keys.length, runs);
    assert.equal(new Set(keys).size, 1);
  });
}

test("two processes that continue the same session run the write once", async (t) => {
  const db = join(folder(t), "s.db");
  const seen: Seen = [];
  const stores = [new SqliteStore(db), new SqliteStore(db), new SqliteStore(db)] as const;
  const open = (store: SqliteStore, steps: ConstructorParameters<typeof ScriptedModel>[0]) =>
    make(steps, { tools: [act(seen, { risk: Risk.Sensitive })], store }).harness;
  const waiting = await open(stores[0], [ACT]).run("go", { ...an, sessionId: "s" });
  await stores[0].decideApproval(waiting.approval!.id, "an", true);
  const both = await Promise.allSettled([open(stores[1], ["ok"]).resume("s", an), open(stores[2], ["ok"]).resume("s", an)]);
  stores.forEach((store) => store.close());
  assert.equal(seen.length, 1);
  assert.equal(both.filter((r) => r.status === "fulfilled").length, 1);
  assert.ok(both.some((r) => r.status === "rejected" && r.reason instanceof Conflict));
});

test("an unexpected error on a write is unknown and its text is hidden", async () => {
  const tool = act([], { risk: Risk.Personal, fails: new TypeError("Bearer abc") });
  const result = await make([ACT, "ok"], { tools: [tool], policy: auto }).harness.run("go", an);
  assert.deepEqual(result.receipts, [{ callId: "call_1", tool: "act", outcome: "unknown", result: "TypeError" }]);
});

test("a tool that never answers is cut at its deadline", async () => {
  const signals: AbortSignal[] = [];
  const tool = act([], { risk: Risk.Personal, timeoutMs: 20, run: (_args, context) => {
    signals.push(context.signal);
    return new Promise(() => {});
  } });
  const result = await make([ACT, "ok"], { tools: [tool], policy: auto }).harness.run("go", an);
  assert.equal(result.receipts[0]?.outcome, "unknown");
  assert.match(String(result.receipts[0]?.result), /no answer after 20 ms/);
  assert.equal(signals[0]?.aborted, true);
});

test("cancel stops a running model call and the session can be resumed", async () => {
  const controller = new AbortController();
  const { harness } = make([() => new Promise(() => {}), "back"]);
  const running = harness.run("go", { ...an, signal: controller.signal });
  setTimeout(() => controller.abort(), 20);
  const cancelled = await running;
  assert.equal(cancelled.status, "cancelled");
  assert.equal((await harness.resume(cancelled.sessionId, an)).text, "back");
});

test("the verifier sends feedback, then gives up", async () => {
  const verdicts: Verdict[] = [{ ok: false, feedback: "missing x" }, { ok: true }];
  const { model, harness } = make(["one", "two"], { verifier: () => verdicts.shift()! });
  assert.equal((await harness.run("go", an)).text, "two");
  assert.match(lastSeen(model), /missing x/);

  const broken = make(["a", "b", "c", "d"], { verifier: () => { throw new Error("no disk"); } }).harness;
  const result = await broken.run("go", an);
  assert.equal(result.status, "unverified");
  assert.match(result.error!, /no disk/);
  assert.equal(result.usage.steps, 3);
});

test("the budget and repeated failures stop the loop", async () => {
  const endless = make(Array(9).fill(ACT), { tools: [act([])], limits: { maxSteps: 4 } }).harness;
  assert.equal((await endless.run("go", an)).status, "budget");
  const failing = make(Array(9).fill(ACT), { tools: [act([], { fails: new ToolError("no") })] }).harness;
  const stuck = await failing.run("go", an);
  assert.equal(stuck.status, "stuck");
  assert.equal(stuck.usage.steps, 3);
});

test("a model failure can be resumed", async () => {
  const store = new SqliteStore();
  const failed = await make([], { store }).harness.run("go", an);
  assert.equal(failed.status, "error");
  assert.equal((await make(["back"], { store }).harness.resume(failed.sessionId, an)).text, "back");
});

test("a new message drops a waiting action, and sessions are private", async () => {
  const seen: Seen = [];
  const { harness } = make([ACT, "dropped"], { tools: [act(seen, { risk: Risk.Sensitive })] });
  const waiting = await harness.run("go", an);
  await assert.rejects(harness.send(waiting.sessionId, "hi", { actor: "binh" }));
  assert.equal((await harness.send(waiting.sessionId, "never mind", an)).text, "dropped");
  assert.equal((await harness.store.approval(waiting.approval!.id))?.state, "rejected");
  assert.equal(seen.length, 0);
});

test("a trimmed context keeps the goal and keeps calls with their results", () => {
  const messages: Message[] = [{ role: "user", content: "GOAL" }];
  for (let n = 0; n < 50; n++) {
    messages.push({ role: "assistant", content: "", toolCalls: [{ id: `${n}`, name: "t", arguments: {} }] });
    messages.push({ role: "tool", toolCallId: `${n}`, name: "t", content: "x".repeat(100) });
  }
  const built = recentWindow({ maxChars: 3000 })("SYS", messages);
  assert.match(built[1]!.content, /^GOAL[^]*\d+ earlier steps were left out/);
  assert.equal(built[2]!.role, "assistant");
  assert.equal(built.at(-1), messages.at(-1));
  assert.ok(JSON.stringify(built).length < 3300);
  assert.equal(recentWindow()("SYS", messages).length, messages.length + 1);
});

test("secrets reach the tool but not the store, the log or the model", async (t) => {
  const log = join(folder(t), "log.jsonl");
  const store = new SqliteStore();
  let received: string | undefined;
  const login = defineTool({
    name: "login", description: "", parameters: object({ password: { type: "string" } }), risk: Risk.Read,
    run: (_args, context) => { received = context.secrets.key; },
  });
  const { model, harness } = make([[["login", { password: "hunter2" }]], "ok"], {
    tools: [login], store, sinks: [jsonlSink(log)] });
  const { sessionId } = await harness.run("go", { ...an, secrets: { key: "TOP-SECRET" } });
  const written = readFileSync(log, "utf8");
  assert.equal(received, "TOP-SECRET");
  assert.match(written, /tool_finished/);
  assert.doesNotMatch(written, /hunter2/);
  const everything = written + JSON.stringify([await store.load(sessionId), model.requests.map((r) => r.messages)]);
  assert.doesNotMatch(everything, /TOP-SECRET/);
});

test("nothing runs when the log is down", async () => {
  const seen: Seen = [];
  const { harness } = make([ACT], {
    tools: [act(seen)], sinks: [(event) => { if (event.kind === "tool_started") throw new Error("disk full"); }] });
  await assert.rejects(harness.run("go", an), /disk full/);
  assert.equal(seen.length, 0);
});

test("evaluate counts passes and keeps the problems", async () => {
  const scores = await evaluate([
    { name: "good", run: () => make(["yes"]).harness.run("q", an), check: (r) => r.text === "yes" },
    { name: "bad", run: async () => { throw new Error("broken"); }, check: () => true },
  ], 2);
  assert.deepEqual(scores.map((s) => [s.passed, s.trials, s.tokens]), [[2, 2, 20], [0, 2, 0]]);
  assert.match(scores[1]!.problems[0]!, /broken/);
});
