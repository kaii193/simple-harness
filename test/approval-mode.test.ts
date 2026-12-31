import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { defineTool, Harness, object, Risk, ScriptedModel } from "../src/index.ts";
import { riskOf } from "../src/tools.ts";
import { ApprovalMode } from "../app/approval/approval-mode.ts";
import { MemoryFile } from "../app/memory/memory-file.ts";
import { en } from "../app/text/en.ts";
import { fileHelper } from "../app/tools/file-helper.ts";
import { fileTools } from "../app/tools/files.ts";
import { historyTools } from "../app/tools/history.ts";
import { memoryTools } from "../app/tools/memory.ts";
import { orderTools } from "../app/tools/orders.ts";
import { sandboxTools } from "../app/tools/sandbox.ts";
import { webTools } from "../app/tools/web.ts";
import { UndoLog } from "../app/workspace/undo-log.ts";
import { Workspace } from "../app/workspace/workspace.ts";

function file(t: TestContext): string {
  const folder = mkdtempSync(join(tmpdir(), "approval-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  return join(folder, "approval.json");
}

test("each mode approves up to its own risk, and the highest risk is always asked about", (t) => {
  const mode = new ApprovalMode(file(t));
  const allowed = () => Object.values(Risk).filter((risk) => mode.allows(risk));
  assert.deepEqual([mode.current, allowed()], ["ask", [Risk.Read]]);
  mode.useNext();
  assert.deepEqual([mode.current, allowed()], ["safe", [Risk.Read, Risk.Personal]]);
  mode.useNext();
  assert.deepEqual([mode.current, allowed()], ["all", [Risk.Read, Risk.Personal, Risk.Sensitive]]);
  mode.useNext();
  assert.equal(mode.current, "ask");
});

test("every tool of the app has the risk that was agreed for it", (t) => {
  const folder = dirname(file(t));
  writeFileSync(join(folder, "a.txt"), "old");
  const workspace = new Workspace(folder, ".");
  const notes = new MemoryFile(join(folder, "notes.md"));
  const tools = [
    ...historyTools(async () => [], en), ...orderTools(en), ...fileTools(workspace, new UndoLog(join(folder, "undo")), en),
    fileHelper(new ScriptedModel([]), [], []), ...memoryTools(notes, notes, en), ...webTools("key", en), ...sandboxTools(workspace, en),
  ];
  const args = { path: "a.txt", old_text: "old", new_text: "new" };
  assert.deepEqual(Object.fromEntries(tools.map((tool) => [tool.name, riskOf(tool, args)])), {
    recent_chats: Risk.Read, get_order: Risk.Read, list_files: Risk.Read, read_file: Risk.Read, look_through_files: Risk.Read,
    write_file: Risk.Personal, edit_file: Risk.Personal, run_command: Risk.Personal,
    cancel_order: Risk.Sensitive, web_search: Risk.Sensitive, read_page: Risk.Sensitive,
    remember: Risk.Irreversible, forget: Risk.Irreversible, run_online_command: Risk.Irreversible, run_program: Risk.Irreversible,
  });
});

test("an approval tells the risk of its tool", async () => {
  const pay = defineTool({ name: "pay", description: "Pay.", parameters: object({}), risk: Risk.Personal, run: () => "paid" });
  const asked = await new Harness({ model: new ScriptedModel([[["pay", {}]]]), tools: [pay] }).run("go", { actor: "me" });
  assert.equal(asked.approval?.risk, Risk.Personal);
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
