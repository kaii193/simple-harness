import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { vi } from "../app/text/vi.ts";
import type { Credential } from "../app/auth/credentials.ts";
import { describeBalance } from "../app/credit/balance.ts";
import { UsageMeter } from "../app/quota/usage-meter.ts";

test("usage survives a restart, is kept per key and starts again each day", (t) => {
  const folder = mkdtempSync(join(tmpdir(), "harness-usage-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const clock = { now: new Date(2026, 0, 15, 23, 59).getTime() };
  const open = () => new UsageMeter(join(folder, "usage.db"), new Map([["a#1", 100]]), () => clock.now);
  const before = open();
  before.add("a#1", 60);
  before.add("a#1", 40);
  before.add("b#1", 5000);
  before.close();

  const after = open();
  assert.deepEqual([after.usedToday("a#1"), after.isSpent("a#1"), after.isSpent("b#1")], [100, true, false]);
  clock.now += 60_000;
  assert.deepEqual([after.usedToday("a#1"), after.isSpent("a#1")], [0, false]);
  after.close();
});

async function deepseekAnswering(t: TestContext, status: number, body: string) {
  const seen: { url: string | undefined; authorization: string | undefined }[] = [];
  const server = createServer((request, response) => {
    seen.push({ url: request.url, authorization: request.headers.authorization });
    response.writeHead(status).end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  const credential: Credential = { name: "deepseek#1", provider: "deepseek", baseUrl, model: "m", apiKey: "k", dailyTokens: null };
  return { credential, seen };
}

test("shows the real balance and says when it is not enough", async (t) => {
  const infos = [{ currency: "USD", total_balance: "1.25" }];
  const enough = await deepseekAnswering(t, 200, JSON.stringify({ is_available: true, balance_infos: infos }));
  assert.equal(await describeBalance(enough.credential, vi.balance), "1.25 USD");
  assert.deepEqual(enough.seen, [{ url: "/user/balance", authorization: "Bearer k" }]);
  const empty = await deepseekAnswering(t, 200, JSON.stringify({ is_available: false, balance_infos: infos }));
  assert.match(await describeBalance(empty.credential, vi.balance), /không đủ để gọi/);
});

test("a failed balance check is explained, never thrown", async (t) => {
  for (const [status, body, expected] of [[401, "", /HTTP 401/], [200, "{}", /không đọc được/], [200, "<html>", /không kết nối/]] as const) {
    assert.match(await describeBalance((await deepseekAnswering(t, status, body)).credential, vi.balance), expected);
  }
  const glm: Credential = { name: "glm#1", provider: "glm", baseUrl: "http://127.0.0.1:9", model: "m", apiKey: "k", dailyTokens: null };
  assert.match(await describeBalance(glm, vi.balance), /không có API xem số dư/);
});
