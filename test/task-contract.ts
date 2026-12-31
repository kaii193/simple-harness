import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { type NewTask, type PendingApproval, type Inbox, Risk, type TaskQueue } from "../src/index.ts";

const MINUTE = 60_000;
const newTask = (changes: Partial<NewTask> = {}): NewTask =>
  ({ id: randomUUID(), sessionId: "chat", actor: "an", goal: "count \"ế\"", writes: false, ...changes });
const approvalFor = (id: string, ttlMs = MINUTE): PendingApproval =>
  ({ id, tool: "save", risk: Risk.Sensitive, summary: "Save?", expiresAt: Date.now() + ttlMs });

export function taskContract(name: string, open: () => Promise<TaskQueue & Inbox> | TaskQueue & Inbox): void {
  test(`${name}: inbox messages keep their order without gaps, and posting one twice changes nothing`, async () => {
    const inbox = await open();
    const post = (id: string, sessionId = "chat") => inbox.post({ id, sessionId, from: "t", kind: "note", text: `text ${id}` });
    await Promise.all(Array.from({ length: 12 }, (_, at) => post(`${at}`)));
    await post("3");
    await post("other", "other chat");
    const messages = await inbox.messagesAfter("chat", 0);
    assert.deepEqual(messages.map(({ position }) => position), Array.from({ length: 12 }, (_, at) => at + 1));
    assert.equal(new Set(messages.map(({ text }) => text)).size, 12);
    assert.deepEqual(await inbox.messagesAfter("chat", 11), messages.slice(11));
  });

  test(`${name}: tasks are given out in order, each to one worker, and adding one twice changes nothing`, async () => {
    const queue = await open();
    const [first, second] = [newTask(), newTask()];
    await queue.addTask(first);
    await queue.addTask(second);
    await queue.addTask({ ...first, goal: "changed" });
    const claimed = await Promise.all(Array.from({ length: 6 }, (_, at) => queue.claimTask(`w${at}`, MINUTE)));
    const given = claimed.filter((task) => task !== null);
    assert.deepEqual(given.map(({ id }) => id).sort(), [first.id, second.id].sort());
    assert.deepEqual(given.find(({ id }) => id === first.id), { ...first, state: "running", attempts: 0, approval: null, decision: null });
  });

  test(`${name}: only one task that writes is open at a time, while reading tasks go on`, async () => {
    const queue = await open();
    const [one, two, reading] = [newTask({ writes: true }), newTask({ writes: true }), newTask()];
    for (const task of [one, two, reading]) await queue.addTask(task);
    const claimed = await Promise.all(["a", "b", "c", "d"].map((owner) => queue.claimTask(owner, MINUTE)));
    const again = await queue.claimTask("e", MINUTE);
    const writers = [...claimed, again].filter((task) => task?.writes);
    assert.equal(writers.length, 1);
    const owner = ["a", "b", "c", "d", "e"][[...claimed, again].findIndex((task) => task?.writes)]!;
    await queue.pauseTask(writers[0]!.id, owner, approvalFor("q"));
    assert.equal((await queue.claimTask("f", MINUTE))?.writes ?? false, false);
    await queue.decideTask("q", "an", true);
    assert.equal((await queue.claimTask("g", MINUTE))!.id, writers[0]!.id);
    assert.equal(await queue.closeTask(writers[0]!.id, "g"), true);
    assert.equal((await queue.claimTask("h", MINUTE))!.writes, true);
  });

  test(`${name}: a task whose worker died is given out again and the attempt is counted`, async () => {
    const queue = await open();
    const task = newTask();
    await queue.addTask(task);
    await queue.claimTask("dead", 1);
    await sleep(20);
    assert.equal((await queue.claimTask("next", MINUTE))!.attempts, 1);
    assert.equal(await queue.renewTask(task.id, "dead", MINUTE), false);
    assert.equal(await queue.closeTask(task.id, "dead"), false);
    assert.equal(await queue.renewTask(task.id, "next", MINUTE), true);
    assert.equal(await queue.releaseTask(task.id, "next"), true);
    assert.equal((await queue.claimTask("third", MINUTE))!.attempts, 1);
    assert.equal(await queue.closeTask(task.id, "third"), true);
    assert.equal(await queue.claimTask("late", MINUTE), null);
    assert.deepEqual((await queue.tasksOf("chat")).map(({ state }) => state), ["closed"]);
  });

  test(`${name}: a waiting task goes on only after its owner decides, once, in time`, async () => {
    const queue = await open();
    const task = newTask();
    await queue.addTask(task);
    await queue.claimTask("a", MINUTE);
    const approval = approvalFor("q1");
    assert.equal(await queue.pauseTask(task.id, "a", approval), true);
    assert.equal(await queue.claimTask("b", MINUTE), null);
    assert.deepEqual((await queue.waitingTasks("an")).map((waiting) => waiting.approval), [approval]);
    assert.deepEqual(await queue.waitingTasks("eve"), []);
    assert.equal(await queue.decideTask("q1", "eve", true), false);
    assert.equal(await queue.decideTask("q1", "an", false), true);
    assert.equal(await queue.decideTask("q1", "an", true), false);
    assert.deepEqual(await queue.waitingTasks("an"), []);
    assert.deepEqual((await queue.claimTask("b", MINUTE))!.decision, { approval: "q1", accept: false });
    await queue.pauseTask(task.id, "b", approvalFor("q2", 1));
    await sleep(20);
    assert.equal(await queue.decideTask("q2", "an", true), false);
    const late = (await queue.claimTask("c", MINUTE))!;
    assert.deepEqual([late.decision, late.attempts], [null, 0]);
  });
}
