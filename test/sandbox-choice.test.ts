import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { SandboxChoice } from "../app/sandbox/choice.ts";

test("the sandbox is on until it is switched off, and the choice is kept after a restart", (t) => {
  const folder = mkdtempSync(join(tmpdir(), "choice-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const path = join(folder, "sandbox.json");
  const first = new SandboxChoice(path);
  assert.equal(first.isOn, true);
  first.make(false);
  assert.equal(new SandboxChoice(path).isOn, false);
  first.make(true);
  assert.equal(new SandboxChoice(path).isOn, true);
  writeFileSync(path, "{broken");
  assert.equal(new SandboxChoice(path).isOn, true);
});
