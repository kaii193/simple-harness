import assert from "node:assert/strict";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import {
  ChatCompletionsModel, defineTool, Harness, type HarnessEvent, type Model, object, type Reply, Risk, ScriptedModel, ToolError,
} from "../src/index.ts";
import { SwitchModel } from "../app/models/switch-model.ts";
import { UsageMeter } from "../app/quota/usage-meter.ts";
import { en } from "../app/text/en.ts";

const me = { actor: "me" };
const line = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`;
const text = (content: string, finish: string | null = null) => line({ choices: [{ delta: { content }, finish_reason: finish }] });

async function serve(t: TestContext, answer: (response: ServerResponse) => Promise<void> | void, silenceMs?: number) {
  let requests = 0;
  const server = createServer((request, response) => {
    request.resume();
    requests += 1;
    void answer(response);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const { port } = server.address() as AddressInfo;
  const model = new ChatCompletionsModel({
    baseUrl: `http://127.0.0.1:${port}`, apiKey: "k", model: "m", backoffMs: 1, ...(silenceMs && { silenceMs }),
  });
  return { model, requests: () => requests };
}

function writer() {
  const written: string[] = [];
  const tool = defineTool({
    name: "write", description: "Write.", parameters: object({ text: { type: "string" } }, ["text"]), risk: Risk.Personal,
    run: (args) => {
      written.push(args.text);
      return "ok";
    },
  });
  return { written, tool };
}

test("an answer cut at the length limit is not done, and resuming asks for the rest", async (t) => {
  const { model } = await serve(t, (response) => void response.end(text("first half", "length")));
  const cut = await new Harness({ model }).run("go", { ...me, onText: () => {} });
  assert.equal(cut.status, "cut_short");
  assert.equal(cut.text, "first half");

  const half = { text: "first half", toolCalls: [], tokens: 1, cutShort: "length" } as Reply;
  const scripted = new ScriptedModel([() => half, "second half"]);
  const harness = new Harness({ model: scripted });
  const { sessionId } = await harness.run("go", me);
  const rest = await harness.resume(sessionId, me);
  assert.deepEqual([rest.status, rest.text], ["done", "second half"]);
  assert.match(scripted.requests[1]!.messages.at(-1)!.content, /cut off.*Continue/);
});

test("a tool call inside a cut answer never runs", async () => {
  const { written, tool } = writer();
  const cut: Reply = { text: "", toolCalls: [{ name: "write", arguments: { text: "half" } }], tokens: 1, cutShort: "length" };
  const model = new ScriptedModel([() => cut, "sorry"]);
  const result = await new Harness({ model, tools: [tool] }).run("go", me);
  assert.equal(result.status, "done");
  assert.deepEqual(written, []);
  assert.match(model.requests[1]!.messages.at(-1)!.content, /failed.*cut off/);
});

test("a filtered answer is cut short and an overloaded model is an error", async (t) => {
  for (const [finish, status] of [["content_filter", "cut_short"], ["sensitive", "cut_short"], ["insufficient_system_resource", "error"]] as const) {
    const { model } = await serve(t, (response) => void response.end(text("", finish)));
    assert.equal((await new Harness({ model }).run("go", { ...me, onText: () => {} })).status, status, finish);
  }
});

test("a silent model is given up early and the next key answers", { timeout: 5_000 }, async (t) => {
  const silent = await serve(t, (response) => {
    response.write(": keep-alive\n\n");
    const beat = setInterval(() => response.write(": keep-alive\n\n"), 20);
    response.on("close", () => clearInterval(beat));
  }, 150);
  const model = new SwitchModel(new Map<string, Model>([["a#1", silent.model], ["b#1", new ScriptedModel(["from b"])]]),
    new UsageMeter(":memory:", new Map()), en.keys, () => {});
  const result = await new Harness({ model }).run("go", { ...me, onText: () => {} });
  assert.deepEqual([result.status, result.text, silent.requests()], ["done", "from b", 1]);
});

test("a slow answer that keeps coming is not given up", async (t) => {
  const { model } = await serve(t, async (response) => {
    for (const word of ["a", "b", "c", "d", "e"]) {
      response.write(text(word));
      await sleep(80);
    }
    response.end(text("", "stop"));
  }, 250);
  const result = await new Harness({ model }).run("go", { ...me, onText: () => {} });
  assert.deepEqual([result.status, result.text], ["done", "abcde"]);
});

test("cancelling while the model is silent is still a cancel", async (t) => {
  const { model } = await serve(t, () => {}, 2_000);
  const stop = new AbortController();
  const running = new Harness({ model }).run("go", { ...me, onText: () => {}, signal: stop.signal });
  await sleep(100);
  stop.abort();
  assert.equal((await running).status, "cancelled");
});

test("a failing hook before a tool stops it, and it runs only after approval", async () => {
  const { written, tool } = writer();
  const seen: string[] = [];
  const steps = () => new ScriptedModel([[["write", { text: "x" }]], "end"]);
  const failing = steps();
  const blocked = new Harness({ model: failing, tools: [tool], hooks: { beforeTool: () => { throw new ToolError("no backup"); } } });
  const asked = await blocked.run("go", me);
  await blocked.answer(asked.sessionId, asked.approval!.id, true, me);
  assert.deepEqual(written, []);
  assert.match(failing.requests[1]!.messages.at(-1)!.content, /not run: no backup/);

  const watched = new Harness({ model: steps(), tools: [tool], hooks: {
    beforeTool: ({ tool: name, args, actor }) => void seen.push(`before ${name} ${args.text} ${actor} ${written.length}`),
    afterTool: ({ outcome, result }) => void seen.push(`after ${outcome} ${result} ${written.length}`),
  } });
  const waiting = await watched.run("go", me);
  assert.deepEqual(seen, []);
  await watched.answer(waiting.sessionId, waiting.approval!.id, true, me);
  assert.deepEqual(seen, ["before write x me 0", "after done ok 1"]);
});

test("a failing hook after a tool is logged and does not change what happened", async () => {
  const { written, tool } = writer();
  const events: HarnessEvent[] = [];
  const harness = new Harness({
    model: new ScriptedModel([[["write", { text: "x" }]], "end"]), tools: [tool], sinks: [(event) => void events.push(event)],
    hooks: { afterTool: () => { throw new Error("secret detail"); } },
  });
  const asked = await harness.run("go", me);
  const result = await harness.answer(asked.sessionId, asked.approval!.id, true, me);
  assert.deepEqual([result.status, result.receipts[0]!.outcome, written.length], ["done", "done", 1]);
  assert.ok(events.some(({ kind }) => kind === "hook_failed"));
  assert.doesNotMatch(JSON.stringify(events), /secret detail/);
});

test("tokens are split into input, output and cached for both kinds of provider", async (t) => {
  const usages = [
    { total_tokens: 110, prompt_tokens: 100, completion_tokens: 10, prompt_cache_hit_tokens: 80 },
    { total_tokens: 55, prompt_tokens: 50, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 20 } },
  ];
  const { model } = await serve(t, (response) => void response.end(JSON.stringify({
    choices: [{ message: usages.length > 1
      ? { content: null, tool_calls: [{ id: "x", function: { name: "none", arguments: "{}" } }] } : { content: "end" } }],
    usage: usages.shift(),
  })));
  const { usage } = await new Harness({ model }).run("go", me);
  assert.equal(usage.tokens, 165);
  assert.deepEqual(usage.split, { input: 150, output: 15, cached: 100 });

  const silent = await new Harness({ model: new ScriptedModel(["end"]) }).run("go", me);
  assert.equal(silent.usage.split, undefined);
});
