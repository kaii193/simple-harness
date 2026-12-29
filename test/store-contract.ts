import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { Conflict, defineTool, Harness, object, Risk, ScriptedModel, type Session, type Store } from "../src/index.ts";

const newSession = (): Session => ({
  id: randomUUID(), actor: "an", status: "running", messages: [{ role: "user", content: "chào \u0000 \"ế\"" }], pending: [], startedCall: null,
  receipts: [], usage: { steps: 0, tokens: 0, ms: 0 }, totalTokens: 0, callCount: 0, verifyRounds: 0, failing: null, error: null, version: 0,
});

export function storeContract(name: string, open: () => Promise<Store> | Store): void {
  test(`${name}: messages are added, everything loads back, and an old copy cannot overwrite a newer one`, async () => {
    const store = await open();
    const session = newSession();
    await store.save(session);
    const stale = (await store.load(session.id))!;
    session.messages.push({ role: "assistant", content: "one", toolCalls: [] }, { role: "user", content: "two" });
    session.totalTokens = 7;
    await store.save(session);
    await store.save(session);
    assert.deepEqual(await store.load(session.id), session);
    assert.equal(session.version, 3);
    stale.messages.push({ role: "user", content: "lost" });
    await assert.rejects(store.save(stale), Conflict);
    await assert.rejects(store.save({ ...newSession(), id: session.id }), Conflict);
    assert.deepEqual(await store.load(session.id), session);
    assert.equal(await store.load("nothing"), null);
  });

  test(`${name}: of many saves at once only one wins`, async () => {
    const store = await open();
    const session = newSession();
    await store.save(session);
    const copies = await Promise.all(Array.from({ length: 8 }, () => store.load(session.id)));
    const results = await Promise.allSettled(copies.map((copy, at) => {
      copy!.messages.push({ role: "user", content: `${at}` });
      return store.save(copy!);
    }));
    assert.equal(results.filter(({ status }) => status === "fulfilled").length, 1);
    assert.equal((await store.load(session.id))!.messages.length, 2);
  });

  test(`${name}: an approval is used once, by its owner, for the same arguments, before it expires`, async () => {
    const store = await open();
    const [id, late] = [randomUUID(), randomUUID()];
    const request = { sessionId: "s", actor: "an", tool: "pay", args: { b: 1, a: 2 }, summary: "Pay" };
    await store.requestApproval({ ...request, id, ttlMs: 60_000 });
    await store.requestApproval({ ...request, id, summary: "changed", ttlMs: 60_000 });
    assert.equal((await store.approval(id))!.summary, "Pay");
    assert.equal(await store.useApproval(id, "an", "pay", request.args), false);
    assert.equal(await store.decideApproval(id, "eve", true), false);
    assert.equal(await store.decideApproval(id, "an", true), true);
    assert.equal(await store.useApproval(id, "an", "pay", { a: 2, b: 2 }), false);
    const uses = await Promise.all(Array.from({ length: 5 }, () => store.useApproval(id, "an", "pay", { a: 2, b: 1 })));
    assert.equal(uses.filter(Boolean).length, 1);
    assert.equal((await store.approval(id))!.state, "used");
    await store.requestApproval({ ...request, id: late, ttlMs: 1 });
    await sleep(20);
    assert.equal(await store.decideApproval(late, "an", true), false);
    assert.equal((await store.approval(late))!.state, "expired");
  });

  test(`${name}: a lease has one owner until it is released or runs out`, async () => {
    const store = await open();
    const id = randomUUID();
    const taken = await Promise.all(["a", "b", "c"].map((owner) => store.acquireLease(id, owner, 60_000)));
    assert.equal(taken.filter(Boolean).length, 1);
    const owner = ["a", "b", "c"][taken.indexOf(true)]!;
    assert.equal(await store.acquireLease(id, owner, 60_000), true);
    await store.releaseLease(id, "someone else");
    assert.equal(await store.acquireLease(id, "d", 60_000), false);
    await store.releaseLease(id, owner);
    assert.equal(await store.acquireLease(id, "d", 1), true);
    await sleep(20);
    assert.equal(await store.acquireLease(id, "e", 60_000), true);
  });

  test(`${name}: a whole run with an approval works`, async () => {
    const store = await open();
    const pay = defineTool({ name: "pay", description: "Pay.", parameters: object({}), risk: Risk.Sensitive, run: () => "paid" });
    const harness = new Harness({ store, tools: [pay], model: new ScriptedModel([[["pay", {}]], "end", "again"]) });
    const waiting = await harness.run("go", { actor: "an" });
    const done = await harness.answer(waiting.sessionId, waiting.approval!.id, true, { actor: "an" });
    assert.deepEqual([done.status, done.receipts[0]!.outcome], ["done", "done"]);
    assert.equal((await harness.send(done.sessionId, "more", { actor: "an" })).text, "again");
  });
}
