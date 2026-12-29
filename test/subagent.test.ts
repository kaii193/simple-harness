import assert from "node:assert/strict";
import { test } from "node:test";
import { defineTool, Harness, object, Risk, ScriptedModel, subagentTool, type Tool } from "../src/index.ts";

const me = { actor: "me" };
const tool = (name: string, risk: Risk, run: () => unknown): Tool => defineTool({ name, description: name, parameters: object({}), risk, run });
const helper = (model: ScriptedModel, tools: Tool[]) => subagentTool({ name: "helper", description: "Helps.", model, tools, system: "You help." });
const lastResult = (model: ScriptedModel) => JSON.parse(model.requests.at(-1)!.messages.at(-1)!.content);

test("a helper works alone, sees only its task, and its tokens count for the whole question", async () => {
  const child = new ScriptedModel([[["read", {}]], "found it"]);
  const parent = new ScriptedModel([[["helper", { task: "find x" }]], "done"]);
  const result = await new Harness({ model: parent, tools: [helper(child, [tool("read", Risk.Read, () => "x")])] }).run("private words", me);
  assert.equal(result.status, "done");
  assert.deepEqual(lastResult(parent).result, { answer: "found it", complete: true });
  assert.equal(result.usage.tokens, 40);
  assert.doesNotMatch(JSON.stringify(child.requests), /private words/);
});

test("a helper can never do what needs a person's approval", async () => {
  let writes = 0;
  const child = new ScriptedModel([[["write", {}]], "could not write"]);
  const parent = new ScriptedModel([[["helper", { task: "write" }]], "done"]);
  await new Harness({ model: parent, tools: [helper(child, [tool("write", Risk.Personal, () => { writes += 1; })])] }).run("go", me);
  assert.equal(writes, 0);
  assert.match(child.requests[1]!.messages.at(-1)!.content, /cannot ask the person/);
});

test("helpers stop when the budget of the whole question is used up", async () => {
  const steps = Array.from({ length: 20 }, (): [string, object][] => [["read", {}]]) as [string, Record<string, unknown>][][];
  const child = new ScriptedModel(steps);
  const parent = new ScriptedModel([[["helper", { task: "loop" }]], "done"]);
  const result = await new Harness({ model: parent, tools: [helper(child, [tool("read", Risk.Read, () => "x")])], limits: { maxTokens: 50 } }).run("go", me);
  assert.equal(result.status, "budget");
  assert.equal(child.requests.length, 4);
});
