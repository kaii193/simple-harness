import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test, type TestContext } from "node:test";
import { vi } from "../app/text/vi.ts";
import { webTools } from "../app/tools/web.ts";
import { Harness, ScriptedModel } from "../src/index.ts";

const an = { actor: "an" };

async function service(t: TestContext, status: number, body: string) {
  const received: { url: string | undefined; authorization: string | undefined; body: unknown }[] = [];
  const server = createServer(async (request, response) => {
    let text = "";
    for await (const chunk of request) text += chunk;
    received.push({ url: request.url, authorization: request.headers.authorization, body: JSON.parse(text) });
    response.writeHead(status).end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  return { received, tools: webTools("SECRET-KEY", vi, `http://127.0.0.1:${(server.address() as AddressInfo).port}`) };
}

async function call(tools: ReturnType<typeof webTools>, name: string, args: Record<string, unknown>, accept = true) {
  const model = new ScriptedModel([[[name, args]], "end"]);
  const harness = new Harness({ model, tools, limits: { maxToolChars: 60_000 } });
  const waiting = await harness.run("go", an);
  assert.equal(waiting.status, "waiting");
  const result = await harness.answer(waiting.sessionId, waiting.approval!.id, accept, an);
  const answer = JSON.parse(model.requests.at(-1)!.messages.at(-1)!.content);
  const everything = JSON.stringify([await harness.store.load(result.sessionId), model.requests.map(({ messages }) => messages)]);
  return { summary: waiting.approval!.summary, answer, everything };
}

test("searches only after approval and shows the whole query", async (t) => {
  const { received, tools } = await service(t, 200,
    JSON.stringify({ results: [{ title: "T", url: "https://a.test", content: "C", score: 1 }] }));
  const refused = await call(tools, "web_search", { query: "giá\nvàng" }, false);
  assert.equal(refused.summary, 'Tìm trên web: "giá vàng"?');
  assert.equal(received.length, 0);

  const { answer, everything } = await call(tools, "web_search", { query: "giá vàng" });
  assert.deepEqual(answer, { outcome: "done", result: [{ title: "T", url: "https://a.test", content: "C" }] });
  assert.deepEqual(received, [{ url: "/search", authorization: "Bearer SECRET-KEY", body: { query: "giá vàng", max_results: 5 } }]);
  assert.doesNotMatch(everything, /SECRET-KEY/);
});

test("reads one page and says when it was cut", async (t) => {
  const { received, tools } = await service(t, 200, JSON.stringify({ results: [{ url: "x", raw_content: "a".repeat(40_001) }] }));
  const { summary, answer } = await call(tools, "read_page", { url: "https://a.test/page" });
  assert.match(summary, /https:\/\/a\.test\/page/);
  assert.deepEqual([answer.result.text.length, answer.result.complete], [40_000, false]);
  assert.deepEqual(received[0]?.body, { urls: ["https://a.test/page"], format: "markdown" });
});

test("refuses addresses that are not web pages", async (t) => {
  const { received, tools } = await service(t, 200, "{}");
  for (const url of ["file:///C:/secret.txt", "javascript:alert(1)", "not an address"]) {
    assert.match((await call(tools, "read_page", { url })).answer.result, /only http and https/);
  }
  assert.equal(received.length, 0);
});

test("explains every failure to the model as a definite failure", async (t) => {
  const failedPage = JSON.stringify({ results: [], failed_results: [{ url: "x", error: "blocked" }] });
  for (const [status, body, reason] of [[401, "", /TAVILY_API_KEY/], [429, "", /too many/], [432, "", /used up/], [500, "", /HTTP 500/],
    [200, "<html>", /could not be reached/], [200, "{}", /unreadable/], [200, failedPage, /could not be read/]] as const) {
    const { tools } = await service(t, status, body);
    const { answer } = await call(tools, "read_page", { url: "https://a.test" });
    assert.equal(answer.outcome, "failed");
    assert.match(answer.result, reason);
  }
});
