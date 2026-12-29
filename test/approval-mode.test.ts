import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { ApprovalMode } from "../app/approval/approval-mode.ts";

const TOOLS = ["write_file", "edit_file", "run_command", "web_search", "read_page", "cancel_order", "docs__delete", "remember", "forget", "run_online_command", "run_program"];

function file(t: TestContext): string {
  const folder = mkdtempSync(join(tmpdir(), "approval-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  return join(folder, "approval.json");
}

test("each mode approves only what it promises, and notes, online commands and real programs are always asked about", (t) => {
  const mode = new ApprovalMode(file(t));
  const allowed = () => TOOLS.filter((tool) => mode.allows(tool));
  assert.deepEqual([mode.current, allowed()], ["ask", []]);
  mode.useNext();
  assert.deepEqual([mode.current, allowed()], ["safe", ["write_file", "edit_file", "run_command"]]);
  mode.useNext();
  assert.deepEqual([mode.current, allowed()], ["all", TOOLS.slice(0, -4)]);
  mode.useNext();
  assert.equal(mode.current, "ask");
});

test("the safe mode is kept after a restart, but approving everything is not", (t) => {
  const path = file(t);
  new ApprovalMode(path).use("safe");
  assert.equal(new ApprovalMode(path).current, "safe");
  new ApprovalMode(path).use("all");
  assert.equal(new ApprovalMode(path).current, "ask");
  for (const broken of ["{", '{"mode":"all"}', "null"]) {
    writeFileSync(path, broken);
    assert.equal(new ApprovalMode(path).current, "ask");
  }
});
