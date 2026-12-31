import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test, type TestContext } from "node:test";
import { ChatCompletionsModel, type ChatCompletionsOptions, defineTool, Harness, type ModelError, object, Risk } from "../src/index.ts";

/** A local endpoint that plays fixed answers and keeps what it was sent. */
async function endpoint(t: TestContext, answers: [status: number, body: string][], extra: Partial<ChatCompletionsOptions> = {}) {
  const received: any[] = [];
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    received.push(JSON.parse(body));
    const [status, answer] = answers.shift() ?? [500, ""];
    response.writeHead(status);
    // Sent in small pieces, so lines and characters are split across packets.
    const bytes = Buffer.from(answer);
    for (let at = 0; at < bytes.length; at += 7) {
      response.write(bytes.subarray(at, at + 7));
      await new Promise((resolve) => setImmediate(resolve));
    }
    response.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const { port } = server.address() as AddressInfo;
  const model = new ChatCompletionsModel({ baseUrl: `http://127.0.0.1:${port}/v1/`, apiKey: "k", model: "m", backoffMs: 1, ...extra });
  return { model, received };
}

const call = (args: string) => ({ id: "x", type: "function", function: { name: "echo", arguments: args } });
const sse = (...chunks: unknown[]) => chunks.map((c) => `data: ${typeof c === "string" ? c : JSON.stringify(c)}\n\n`).join("");
const delta = (value: unknown, finish: string | null = null) => ({ choices: [{ delta: value, finish_reason: finish }] });

const echo = defineTool({
  name: "echo", description: "Echo.", parameters: object({ text: { type: "string" } }, ["text"]), risk: Risk.Read, run: (args) => args.text });

test("retries, sends the right format and reports broken arguments to the model", async (t) => {
  const { model, received } = await endpoint(t, [
    [503, ""],
    [200, JSON.stringify({
      choices: [{ message: { content: null, tool_calls: [call('{"text":"a"}'), call("{broken")] } }],
      usage: { total_tokens: 10 },
    })],
    [200, JSON.stringify({ choices: [{ message: { content: "bye" } }] })],
  ]);
  const result = await new Harness({ model, tools: [echo] }).run("go", { actor: "an" });
  assert.equal(result.text, "bye");
  assert.equal(result.totalTokens, 10);
  assert.equal(received.length, 3);
  assert.deepEqual(received[0].tools[0].function.parameters.required, ["text"]);
  const sent = received[2].messages;
  assert.deepEqual(sent.map((m: any) => m.role), ["system", "user", "assistant", "tool", "tool"]);
  assert.deepEqual(sent[2].tool_calls.map((c: any) => c.id), [sent[3].tool_call_id, sent[4].tool_call_id]);
  assert.match(sent[4].content, /not valid JSON/);
});

test("streams text and assembles tool calls from pieces", async (t) => {
  const { model } = await endpoint(t, [
    [200, sse(
      delta({ tool_calls: [{ index: 0, id: "x", function: { name: "echo", arguments: "" } }] }),
      delta({ tool_calls: [{ index: 0, function: { arguments: '{"te' } }] }),
      delta({ tool_calls: [{ index: 0, function: { arguments: 'xt":"a"}' } }] }),
      delta({}, "tool_calls"), { choices: [], usage: { total_tokens: 7 } }, "[DONE]")],
    [200, sse(delta({ content: "Xin " }), delta({ content: "chào ế" }), delta({}, "stop"), "[DONE]")],
  ]);
  const pieces: string[] = [];
  const result = await new Harness({ model, tools: [echo] }).run("go", { actor: "an", onText: (p) => pieces.push(p) });
  assert.equal(result.text, "Xin chào ế");
  assert.deepEqual(pieces, ["Xin ", "chào ế"]);
  assert.equal(result.totalTokens, 7);
});

test("a cut stream, a refusal and an unreadable reply stop as errors that can be resumed", async (t) => {
  const { model, received } = await endpoint(t, [
    [200, sse(delta({ content: "half" }))], [401, "secret detail"], [200, "<html>"],
  ]);
  const harness = new Harness({ model });
  const cut = await harness.run("go", { actor: "an", onText: () => {} });
  assert.match(cut.error!, /cut off/);
  const refused = await harness.resume(cut.sessionId, { actor: "an" });
  assert.match(refused.error!, /HTTP 401/);
  const unreadable = await harness.resume(cut.sessionId, { actor: "an" });
  assert.match(unreadable.error!, /could not be read/);
  assert.equal(unreadable.status, "error");
  assert.equal(received.length, 3);
});

test("an error carries its status and code, hides its text and is not retried when the code says so", async (t) => {
  const body = JSON.stringify({ error: { code: "1113", message: "secret detail" } });
  const { model, received } = await endpoint(t, [[429, body]], { noRetryCodes: new Set(["1113"]) });
  const request = { messages: [], tools: [], signal: new AbortController().signal };
  await assert.rejects(model.complete(request), (error: ModelError) => {
    assert.deepEqual([error.status, error.code], [429, "1113"]);
    assert.doesNotMatch(error.message, /secret detail/);
    return true;
  });
  assert.equal(received.length, 1);

  const other = await endpoint(t, [[429, body], [200, JSON.stringify({ choices: [{ message: { content: "ok" } }] })]]);
  assert.equal((await other.model.complete(request)).text, "ok");
});

test("an error without a code reports only its status", async (t) => {
  for (const body of ["{\"error\":{}}", "{\"error\":{\"code\":null}}", "not json"]) {
    const { model } = await endpoint(t, [[402, body]]);
    await assert.rejects(model.complete({ messages: [], tools: [], signal: new AbortController().signal }),
      { message: "the model endpoint refused the request: HTTP 402", status: 402, code: undefined });
  }
});
