import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Harness, ScriptedModel } from "../src/index.ts";
import { displayName } from "../app/models/display-name.ts";
import { en } from "../app/text/en.ts";
import { fileTools } from "../app/tools/files.ts";
import { UndoLog } from "../app/workspace/undo-log.ts";
import { Workspace } from "../app/workspace/workspace.ts";

test("changing the folder moves the file tools, but never onto the app itself", async (t) => {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "workspace-")));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const app = join(base, "app");
  const notes = join(base, "my notes");
  for (const folder of [join(app, "src"), join(app, "workspace", "inner"), notes]) mkdirSync(folder, { recursive: true });
  writeFileSync(join(app, "workspace", "old.txt"), "old");
  writeFileSync(join(notes, "new.txt"), "new");
  const workspace = new Workspace(join(app, "workspace"), app);

  assert.equal(workspace.use(join(base, "nothing")), "missing");
  assert.equal(workspace.use(join(notes, "new.txt")), "missing");
  for (const folder of [base, app, join(app, "src")]) assert.equal(workspace.use(folder), "app-folder", folder);
  assert.equal(workspace.root, join(app, "workspace"));
  assert.equal(workspace.use(join(app, "workspace", "inner")), null);

  const model = new ScriptedModel([
    [["read_file", { path: "new.txt" }]], [["read_file", { path: "../app/workspace/old.txt" }]], "done",
  ]);
  const harness = new Harness({ model, tools: fileTools(workspace, new UndoLog(join(base, "undo")), en) });
  assert.equal(workspace.use(`"${notes}"`), null);
  await harness.run("read", { actor: "me" });
  const [inside, outside] = model.requests.at(-1)!.messages.filter(({ role }) => role === "tool");
  assert.match(inside!.content, /new/);
  assert.match(outside!.content, /only visible files inside the workspace/);
  assert.equal(workspace.used.length, 3);
});

test("a key number is shown only when a provider has several keys", () => {
  const names = ["deepseek#1", "deepseek#2", "glm#1"];
  assert.deepEqual(names.map((name) => displayName(name, names)), ["deepseek (key 1)", "deepseek (key 2)", "glm"]);
});
