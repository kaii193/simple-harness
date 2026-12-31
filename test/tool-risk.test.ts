import assert from "node:assert/strict";
import { test } from "node:test";
import { defineTool, Harness, object, Risk, riskOf, ScriptedModel, SqliteStore, type Tool } from "../src/index.ts";

const withRisk = (risk: unknown): Tool => ({ name: "pay", description: "d", parameters: object({}), run: () => "paid", risk } as Tool);
const harnessWith = (tool: Tool) => new Harness({ model: new ScriptedModel([]), store: new SqliteStore(), tools: [tool] });

test("a tool without a usable risk is refused before anything runs", () => {
  for (const risk of [undefined, null, "read", -1, 4, 1.5]) {
    assert.throws(() => harnessWith(withRisk(risk)), /tool pay needs a risk/, `risk ${String(risk)}`);
  }
});

test("a tool with a level or a function of its arguments is accepted", () => {
  for (const risk of [Risk.Read, Risk.Personal, Risk.Sensitive, Risk.Irreversible, () => Risk.Read]) harnessWith(withRisk(risk));
});

test("a risk function that gives no usable level counts as the riskiest", () => {
  assert.equal(riskOf(withRisk(() => undefined), {}), Risk.Irreversible);
  assert.equal(riskOf(withRisk(() => { throw new Error("broken"); }), {}), Risk.Irreversible);
  assert.equal(riskOf(withRisk(() => Risk.Personal), {}), Risk.Personal);
});

test("TypeScript refuses a tool that does not state its risk", () => {
  // @ts-expect-error
  const tool = defineTool({ name: "pay", description: "d", parameters: object({}), run: () => "paid" });
  assert.throws(() => harnessWith(tool), /tool pay needs a risk/);
});
