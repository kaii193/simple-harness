import assert from "node:assert/strict";
import { test } from "node:test";
import { vi } from "../app/text/vi.ts";
import { diagnose } from "../app/credit/trouble.ts";
import { SwitchModel } from "../app/models/switch-model.ts";
import { UsageMeter } from "../app/quota/usage-meter.ts";
import { Harness, type Model, ModelError, ScriptedModel } from "../src/index.ts";

const an = { actor: "an" };
const failsWith = (status?: number, code?: string) => () => {
  throw new ModelError("refused", { ...(status && { status }), code });
};

function chat(models: Record<string, Model>, limits: Record<string, number> = {}) {
  const notices: string[] = [];
  const clock = { now: new Date(2026, 0, 15, 9).getTime() };
  const meter = new UsageMeter(":memory:", new Map(Object.entries(limits)), () => clock.now);
  const model = new SwitchModel(new Map(Object.entries(models)), meter, vi.keys, (from, to, reason) => notices.push(`${from}>${to} ${reason}`),
    () => clock.now);
  return { model, notices, clock, harness: new Harness({ model }) };
}

test("switching by hand keeps the conversation", async () => {
  const glm = new ScriptedModel(["from glm"]);
  const { model, harness, notices } = chat({ "deepseek#1": new ScriptedModel(["from deepseek"]), "glm#1": glm });
  const first = await harness.run("question one", an);
  assert.equal(model.use("glm"), true);
  assert.equal((await harness.send(first.sessionId, "question two", an)).text, "from glm");
  assert.match(JSON.stringify(glm.requests[0]!.messages), /question one.*from deepseek.*question two/);
  assert.deepEqual(notices, []);
  assert.equal(model.use("other"), false);
  assert.equal(model.current, "glm#1");
});

test("a key without credit hands over to the next key and is never called again", async () => {
  const empty = new ScriptedModel([failsWith(402)]);
  const { model, harness, notices, clock } = chat({
    "deepseek#1": empty, "deepseek#2": new ScriptedModel(["one", failsWith(429, "1113")]), "glm#1": new ScriptedModel(["two"]) });
  const first = await harness.run("go", an);
  assert.equal(first.text, "one");
  clock.now += 60 * 60_000;
  assert.equal((await harness.send(first.sessionId, "again", an)).text, "two");
  assert.deepEqual(notices, ["deepseek#1>deepseek#2 hết credit", "deepseek#2>glm#1 hết credit"]);
  assert.equal(empty.requests.length, 1);
  assert.deepEqual(model.status().map(({ name, state, usedToday, isCurrent }) => [name, state, usedToday, isCurrent]), [
    ["deepseek#1", "hết credit", 0, false], ["deepseek#2", "hết credit", 10, false], ["glm#1", "sẵn sàng", 10, true]]);
});

test("a rate-limited key rests for a minute, then works again", async () => {
  const only = new ScriptedModel([failsWith(429, "1302"), "back"]);
  const { harness, clock } = chat({ "glm#1": only });
  const first = await harness.run("go", an);
  assert.equal(first.status, "error");
  clock.now += 20_000;
  assert.match((await harness.resume(first.sessionId, an)).error!, /nghỉ thêm 40 giây/);
  assert.equal(only.requests.length, 1);
  clock.now += 40_000;
  assert.equal((await harness.resume(first.sessionId, an)).text, "back");
});

test("a network failure moves on but leaves the key usable", async () => {
  const { model, harness } = chat({ "deepseek#1": new ScriptedModel([failsWith()]), "glm#1": new ScriptedModel(["ok"]) });
  assert.equal((await harness.run("go", an)).text, "ok");
  assert.equal(model.status()[0]!.state, "sẵn sàng");
});

test("stops with every reason when no key works, and choosing a key by hand tries it again", async () => {
  const { model, harness } = chat({
    "deepseek#1": new ScriptedModel([failsWith(401)]), "glm#1": new ScriptedModel([failsWith(429, "1113"), "topped up"]) });
  const failed = await harness.run("go", an);
  assert.equal(failed.status, "error");
  assert.match(failed.error!, /deepseek: bị từ chối.*glm: hết credit/);
  assert.equal(model.current, "deepseek#1");
  model.use("glm");
  assert.equal((await harness.resume(failed.sessionId, an)).text, "topped up");
});

test("does not hand over after part of an answer was shown or after a cancel", async () => {
  const half = new ScriptedModel([(request) => { request.onText?.("half"); throw new ModelError("cut off"); }]);
  const spare = new ScriptedModel(["spare"]);
  const shown = await chat({ "a#1": half, "b#1": spare }).harness.run("go", { ...an, onText: () => {} });
  assert.match(shown.error!, /cut off/);

  const controller = new AbortController();
  const cancelled = new ScriptedModel([() => { controller.abort(); throw new ModelError("late"); }]);
  const result = await chat({ "a#1": cancelled, "b#1": spare }).harness.run("go", { ...an, signal: controller.signal });
  assert.equal(result.status, "cancelled");
  assert.equal(spare.requests.length, 0);
});

test("a key stops at its daily limit and works again the next day", async () => {
  const limited = new ScriptedModel(["one", "tomorrow"]);
  const { model, harness, notices, clock } = chat({ "deepseek#1": limited, "glm#1": new ScriptedModel(["two"]) }, { "deepseek#1": 10 });
  const first = await harness.run("go", an);
  assert.equal(first.text, "one");
  assert.equal((await harness.send(first.sessionId, "more", an)).text, "two");
  assert.deepEqual(notices, ["deepseek#1>glm#1 hết hạn mức hôm nay"]);
  assert.equal(limited.requests.length, 1);
  clock.now += 24 * 60 * 60_000;
  model.use("deepseek");
  assert.equal((await harness.send(first.sessionId, "next day", an)).text, "tomorrow");
});

test("choosing a key by hand does not bypass its daily limit", async () => {
  const limited = new ScriptedModel(["one", "never"]);
  const { model, harness } = chat({ "deepseek#1": limited }, { "deepseek#1": 10 });
  const first = await harness.run("go", an);
  model.use("deepseek#1");
  assert.match((await harness.send(first.sessionId, "more", an)).error!, /deepseek: hết hạn mức hôm nay/);
  assert.equal(limited.requests.length, 1);
});

test("tells the kinds of trouble apart", () => {
  const kind = (status: number, code?: string) => diagnose(new ModelError("x", { status, code }));
  assert.deepEqual([kind(402), kind(429, "1310"), kind(401), kind(429, "1311"), kind(429), kind(503)],
    ["out-of-credit", "out-of-credit", "rejected", "rejected", "busy", "failed"]);
});
