import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Harness, ScriptedModel, SqliteStore } from "../src/index.ts";
import { storeContract } from "./store-contract.ts";
import { taskContract } from "./task-contract.ts";

storeContract("sqlite", () => new SqliteStore());
taskContract("sqlite", () => new SqliteStore());

test("a chat saved in the old format opens, goes on, and is moved to the new format", async (t) => {
  const folder = mkdtempSync(join(tmpdir(), "store-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const path = join(folder, "old.db");
  const old = new DatabaseSync(path);
  old.exec("CREATE TABLE sessions (id TEXT PRIMARY KEY, version INTEGER NOT NULL, status TEXT NOT NULL, body TEXT NOT NULL)");
  const messages = [{ role: "user", content: "old question" }, { role: "assistant", content: "old answer", toolCalls: [] }];
  old.prepare("INSERT INTO sessions VALUES ('s', 4, 'done', ?)").run(JSON.stringify({
    id: "s", actor: "an", status: "done", messages, pending: [], startedCall: null, receipts: [], usage: { steps: 1, tokens: 1, ms: 1 },
    totalTokens: 1, callCount: 0, verifyRounds: 0, failing: null, error: null, version: 3 }));
  const store = new SqliteStore(path);
  assert.deepEqual((await store.load("s"))!.messages, messages);
  const model = new ScriptedModel(["new answer"]);
  await new Harness({ store, model }).send("s", "new question", { actor: "an" });
  assert.deepEqual((await store.load("s"))!.messages.map(({ content }) => content), ["old question", "old answer", "new question", "new answer"]);
  const { body } = old.prepare("SELECT body FROM sessions").get()!;
  assert.doesNotMatch(String(body), /question/);
  store.close();
  old.close();
});
