import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import {
  ChatCompletionsModel, defineTool, Harness, type HarnessEvent, object, type Reply, Risk, ScriptedModel, SqliteStore, ToolError,
} from "../src/index.ts";
import { attachedImages } from "../app/workspace/attached-images.ts";

const me = { actor: "me" };
const image = { mediaType: "image/png", data: "QUJD" };
const say = (text: string): Reply => ({ text, toolCalls: [], tokens: 5 });

async function endpoint(t: TestContext, answers: string[]) {
  const received: any[] = [];
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    received.push(JSON.parse(body));
    response.end(answers.shift());
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const { port } = server.address() as AddressInfo;
  return { received, model: new ChatCompletionsModel({ baseUrl: `http://127.0.0.1:${port}`, apiKey: "k", model: "m" }) };
}

const look = (run: (id: string) => unknown, risk: Risk = Risk.Read, name = "look") => defineTool({
  name, description: "Look.", parameters: object({ id: { type: "string" } }, ["id"]), risk, run: (args) => run(args.id) });

test("images reach the model as image parts and stay with the chat", async (t) => {
  const answer = JSON.stringify({ choices: [{ message: { content: "red" } }] });
  const { model, received } = await endpoint(t, [answer, answer]);
  const harness = new Harness({ model });
  const { sessionId } = await harness.run({ text: "which colour?", images: [image] }, me);
  await harness.send(sessionId, "sure?", me);
  const parts = [{ type: "image_url", image_url: { url: "data:image/png;base64,QUJD" } }, { type: "text", text: "which colour?" }];
  assert.deepEqual(received[1].messages[1], { role: "user", content: parts });
  assert.equal(received[1].messages.at(-1).content, "sure?");
});

test("reasoning is kept and sent back, streamed or whole, but never shown or logged", async (t) => {
  const line = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`;
  const { model, received } = await endpoint(t, [
    JSON.stringify({ choices: [{ message: { content: null, reasoning_content: "SECRET THOUGHT",
      tool_calls: [{ id: "x", function: { name: "look", arguments: '{"id":"1"}' } }] } }] }),
    line({ choices: [{ delta: { reasoning_content: "SECRET " } }] }) + line({ choices: [{ delta: { reasoning_content: "TWO" } }] })
      + line({ choices: [{ delta: { content: "hi" }, finish_reason: "stop" }] }),
    JSON.stringify({ choices: [{ message: { content: "end" } }] }),
  ]);
  const events: HarnessEvent[] = [];
  const shown: string[] = [];
  const harness = new Harness({ model, tools: [look(() => "ok", Risk.Personal)], sinks: [(event) => void events.push(event)] });
  const asked = await harness.run("go", me);
  const result = await harness.answer(asked.sessionId, asked.approval!.id, true, { ...me, onText: (text) => void shown.push(text) });
  await harness.send(result.sessionId, "more", me);
  const sent = received[2].messages.filter(({ role }: any) => role === "assistant");
  assert.deepEqual(sent.map((message: any) => message.reasoning_content), ["SECRET THOUGHT", "SECRET TWO"]);
  assert.deepEqual(shown, ["hi"]);
  assert.doesNotMatch(JSON.stringify([events, result]), /SECRET/);
});

test("reads run together, their results keep the order, and a write waits for them", async () => {
  let running = 0;
  let most = 0;
  const log: string[] = [];
  const read = look(async (id) => {
    running += 1;
    most = Math.max(most, running);
    await sleep(id === "a" ? 60 : 10);
    running -= 1;
    if (id === "bad") throw new ToolError("no such thing");
    log.push(id);
    return id;
  });
  const write = look((id) => {
    log.push(`${id} while ${running}`);
    return id;
  }, Risk.Personal, "change");
  const model = new ScriptedModel([[["look", { id: "a" }], ["look", { id: "bad" }], ["look", { id: "c" }], ["change", { id: "w" }], ["look", { id: "d" }]], "end"]);
  const hooked: string[] = [];
  const harness = new Harness({ model, tools: [read, write], hooks: { afterTool: ({ args }) => void hooked.push(String(args.id)) } });
  const asked = await harness.run("go", me);
  assert.equal(asked.status, "waiting");
  await harness.answer(asked.sessionId, asked.approval!.id, true, me);
  assert.equal(most, 3);
  assert.deepEqual(log, ["c", "a", "w while 0", "d"]);
  assert.deepEqual(hooked, ["a", "bad", "c", "w", "d"]);
  const results = model.requests[1]!.messages.filter(({ role }) => role === "tool").map(({ content }) => JSON.parse(content));
  assert.deepEqual(results.map(({ outcome, result }) => `${outcome} ${result}`),
    ["done a", "failed no such thing", "done c", "done w", "done d"]);
});

test("no more reads run together than the limit, and a policy can still refuse one", async () => {
  let running = 0;
  let most = 0;
  const read = look(async () => {
    most = Math.max(most, ++running);
    await sleep(10);
    running -= 1;
  });
  const ids = ["1", "2", "secret", "4", "5", "6"];
  const model = new ScriptedModel([ids.map((id) => ["look", { id }] as [string, { id: string }]), "end"]);
  const harness = new Harness({ model, tools: [read], limits: { maxParallelReads: 2 },
    policy: (_tool, { id }) => id === "secret" ? { action: "deny", reason: "private" } : { action: "allow" } });
  assert.equal((await harness.run("go", me)).status, "done");
  assert.equal(most, 2);
  const results = model.requests[1]!.messages.filter(({ role }) => role === "tool").map(({ content }) => content);
  assert.equal(results.length, 6);
  assert.match(results[2]!, /not allowed: private/);
});

test("a long chat is summarized once, keeps the goal, the newest steps and the full stored history", async () => {
  const store = new SqliteStore();
  const events: string[] = [];
  const model = new ScriptedModel(["one", "two", () => say("SHORT VERSION"), "three", "four"]);
  const harness = new Harness({
    model, store, summary: { atChars: 5_000, keepChars: 1_500 }, sinks: [({ kind }) => void events.push(kind)] });
  const { sessionId } = await harness.run("THE GOAL", me);
  await harness.send(sessionId, `middle ${"x".repeat(4_000)}`, me);
  const third = await harness.send(sessionId, `newest ${"y".repeat(1_000)}`, me);
  assert.deepEqual([third.text, third.usage.tokens], ["three", 15]);
  assert.deepEqual(model.requests[2]!.tools, []);
  assert.match(model.requests[2]!.messages[1]!.content, /PERSON: THE GOAL[^]*ASSISTANT: one[^]*PERSON: middle/);

  await harness.send(sessionId, "last", me);
  const seen = model.requests[4]!.messages;
  const everything = seen.map(({ content }) => content).join("\n");
  assert.match(seen[1]!.content, /^THE GOAL[^]*<summary>\nSHORT VERSION\n<\/summary>[^]*word for word:\nmiddle/);
  assert.match(everything, /newest y[^]*three[^]*last/);
  assert.equal(events.filter((kind) => kind === "history_summarized").length, 1);
  assert.equal((await store.load(sessionId))!.messages.length, 8);
});

test("a tool result is never separated from its call, and a second summary builds on the first", async () => {
  const read = look(() => "z".repeat(1_500));
  const steps = Array.from({ length: 6 }, (_, at): [string, { id: string }][] => [["look", { id: `${at}` }]]);
  let summaries = 0;
  const scripted = new ScriptedModel([...steps, "end"]);
  const asked: string[] = [];
  const model = { complete: async (request: Parameters<ScriptedModel["complete"]>[0]) => {
    if (request.tools.length) return scripted.complete(request);
    asked.push(request.messages[1]!.content);
    return say(`SUMMARY ${++summaries}`);
  } };
  const result = await new Harness({ model, tools: [read], summary: { atChars: 4_000, keepChars: 1_800 } }).run("go", me);
  assert.equal(result.status, "done");
  assert.ok(summaries >= 2);
  assert.match(asked[1]!, /^Summary of what came before:\nSUMMARY 1/);
  for (const { messages } of scripted.requests) {
    const calls = new Set(messages.flatMap((message) => message.role === "assistant" ? message.toolCalls.map(({ id }) => id) : []));
    for (const message of messages) if (message.role === "tool") assert.ok(calls.has(message.toolCallId));
  }
});

test("when the summary fails the answer still comes, and it is tried only once per question", async () => {
  let tries = 0;
  const model = { complete: async ({ tools, messages }: Parameters<ScriptedModel["complete"]>[0]): Promise<Reply> => {
    if (!tools.length) {
      tries += 1;
      return { ...say("half"), cutShort: "length" };
    }
    return messages.length < 6 ? { text: "", toolCalls: [{ name: "look", arguments: { id: `${messages.length}` } }], tokens: 1 } : say("end");
  } };
  const harness = new Harness({ model, tools: [look(() => "z".repeat(900))], summary: { atChars: 1_000, keepChars: 100 } });
  const result = await harness.run(`go ${"x".repeat(1_000)}`, me);
  assert.deepEqual([result.status, result.text, tries], ["done", "end", 1]);
});

test("image files named in a question are attached, and anything else is not", (t) => {
  const folder = mkdtempSync(join(tmpdir(), "images-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const png = Buffer.from("\u0089PNG\r\n\u001a\n rest", "latin1");
  for (const name of ["a.png", "my photo.PNG", "b.jpg"]) writeFileSync(join(folder, name), png);
  writeFileSync(join(folder, "fake.png"), "plain text");
  writeFileSync(join(folder, "big.png"), Buffer.concat([png, Buffer.alloc(5_000_000)]));
  const found = attachedImages(`compare a.png, "${join(folder, "my photo.PNG")}" and b.jpg? also a.png fake.png big.png none.png //server/x.png`, [folder]);
  assert.deepEqual(found.names, ["a.png", "my photo.PNG", "b.jpg"]);
  assert.deepEqual(found.refused, ["fake.png", "big.png"]);
  assert.deepEqual(found.images[2], { mediaType: "image/png", data: png.toString("base64") });
  assert.deepEqual(attachedImages("hello", [folder]), { images: [], names: [], refused: [] });
});
