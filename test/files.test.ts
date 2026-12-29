import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { vi } from "../app/text/vi.ts";
import { UndoLog } from "../app/workspace/undo-log.ts";
import { Workspace } from "../app/workspace/workspace.ts";
import { fileTools } from "../app/tools/files.ts";
import { Harness, ScriptedModel } from "../src/index.ts";

const an = { actor: "an" };

function workspace(t: TestContext) {
  const outside = mkdtempSync(join(tmpdir(), "harness-files-"));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  const root = join(outside, "workspace");
  const tools = fileTools(new Workspace(root, "."), new UndoLog(join(outside, "undo")), vi);
  writeFileSync(join(outside, "secret.txt"), "TOP-SECRET");
  return { outside, root, tools, undo: new UndoLog(join(outside, "undo")) };
}

function start(tools: ReturnType<typeof fileTools>, name: string, args: Record<string, unknown>) {
  const model = new ScriptedModel([[[name, args]], "end"]);
  const harness = new Harness({ model, tools });
  const lastToolResult = () => JSON.parse(model.requests.at(-1)!.messages.at(-1)!.content);
  return { harness, lastToolResult };
}

test("lists visible files in nested folders and reads one without approval", async (t) => {
  const { root, tools } = workspace(t);
  mkdirSync(join(root, "sub"));
  writeFileSync(join(root, "sub", "a.txt"), "xin chào");
  writeFileSync(join(root, ".env"), "KEY=1");
  const listing = start(tools, "list_files", {});
  await listing.harness.run("go", an);
  assert.deepEqual(listing.lastToolResult().result, { files: ["sub/a.txt"], complete: true });
  const reading = start(tools, "read_file", { path: "sub/a.txt" });
  assert.equal((await reading.harness.run("go", an)).status, "done");
  assert.equal(reading.lastToolResult().result, "xin chào");
});

test("writes only after approval and shows what will be written", async (t) => {
  const { root, tools } = workspace(t);
  for (const accept of [false, true]) {
    const { harness } = start(tools, "write_file", { path: "new/b.txt", content: "nội dung" });
    const waiting = await harness.run("go", an);
    assert.equal(waiting.status, "waiting");
    assert.match(waiting.approval!.summary, /Tạo mới new\/b\.txt[^]*nội dung/);
    assert.equal(existsSync(join(root, "new")), false);
    await harness.answer(waiting.sessionId, waiting.approval!.id, accept, an);
    assert.equal(existsSync(join(root, "new", "b.txt")), accept);
  }
  assert.equal(readFileSync(join(root, "new", "b.txt"), "utf8"), "nội dung");
});

test("warns before replacing a file and hides terminal control codes", async (t) => {
  const { root, tools } = workspace(t);
  writeFileSync(join(root, "a.txt"), "old");
  const { harness } = start(tools, "write_file", { path: "a.txt", content: "\u001b[2Jnew\r" });
  const { approval } = await harness.run("go", an);
  assert.match(approval!.summary, /GHI ĐÈ a\.txt, đang có 3 byte/);
  assert.doesNotMatch(approval!.summary, /[\u001b\r]/);
});

test("refuses every path that leaves the workspace or is hidden", async (t) => {
  const { outside, root, tools } = workspace(t);
  writeFileSync(join(root, ".env"), "KEY=TOP-SECRET");
  symlinkSync(outside, join(root, "link"), "junction");
  symlinkSync(join(outside, "missing"), join(root, "dangling"), "junction");
  const paths = ["../secret.txt", "..\\secret.txt", "sub/../../secret.txt", join(outside, "secret.txt"), "/secret.txt",
    "C:secret.txt", ".env", "a.txt:stream", "link/secret.txt", "link/new.txt", "dangling/new.txt", "CON", "nul.txt"];
  for (const path of paths) {
    const reading = start(tools, "read_file", { path });
    await reading.harness.run("go", an);
    assert.equal(reading.lastToolResult().outcome, "failed", path);
    assert.doesNotMatch(JSON.stringify(reading.lastToolResult()), /TOP-SECRET/, path);

    const writing = start(tools, "write_file", { path, content: "changed" });
    const waiting = await writing.harness.run("go", an);
    assert.match(waiting.approval!.summary, /không hợp lệ/, path);
    await writing.harness.answer(waiting.sessionId, waiting.approval!.id, true, an);
    assert.equal(writing.lastToolResult().outcome, "failed", path);
  }
  assert.equal(readFileSync(join(outside, "secret.txt"), "utf8"), "TOP-SECRET");
  assert.equal(existsSync(join(outside, "new.txt")), false);
  assert.equal(existsSync(join(outside, "missing")), false);
});

test("refuses folders, missing, binary and very long files", async (t) => {
  const { root, tools } = workspace(t);
  mkdirSync(join(root, "sub"));
  writeFileSync(join(root, "image.bin"), Buffer.from([1, 0, 2]));
  writeFileSync(join(root, "long.txt"), "x".repeat(50_001));
  for (const [path, reason] of [["sub", /no such file/], ["none.txt", /no such file/], ["image.bin", /not a text file/],
    ["long.txt", /longer than/]] as const) {
    const { harness, lastToolResult } = start(tools, "read_file", { path });
    await harness.run("go", an);
    assert.match(lastToolResult().result, reason);
  }
});

async function approveAll(tools: ReturnType<typeof fileTools>, name: string, args: Record<string, unknown>) {
  const { harness, lastToolResult } = start(tools, name, args);
  let result = await harness.run("go", an);
  const summary = result.approval?.summary;
  if (result.approval) result = await harness.answer(result.sessionId, result.approval.id, true, an);
  return { summary, ...lastToolResult() };
}

test("edits one place, shows only that change, and keeps Windows line breaks", async (t) => {
  const { root, tools } = workspace(t);
  const file = join(root, "a.txt");
  writeFileSync(file, "\ufeffone\r\ntwo $1\r\nthree\r\n");
  const { summary, outcome, result } = await approveAll(tools, "edit_file", { path: "a.txt", old_text: "two $1\nthree", new_text: "2 $&\nthree" });
  assert.equal(outcome, "done");
  assert.deepEqual(result, { path: "a.txt", added: 1, removed: 1 });
  assert.match(summary!, /^Sửa a\.txt\n[^]*- two \$1\n[^]*\+ 2 \$&/);
  assert.equal(readFileSync(file, "utf8"), "\ufeffone\r\n2 $&\r\nthree\r\n");
});

test("an edit that cannot work is refused without asking and leaves the file alone", async (t) => {
  const { outside, root, tools } = workspace(t);
  const file = join(root, "a.txt");
  writeFileSync(file, "x = 1\nx = 1\ny\n");
  writeFileSync(join(root, "old.txt"), Buffer.from([0x63, 0x61, 0x66, 0xe9]));
  for (const [args, reason] of [
    [{ path: "a.txt", old_text: "z", new_text: "" }, /not found/],
    [{ path: "a.txt", old_text: "x = 1", new_text: "x = 2" }, /more than once/],
    [{ path: "a.txt", old_text: "y", new_text: "y" }, /are the same/],
    [{ path: "a.txt", old_text: "y", new_text: "y".repeat(50_000) }, /longer than/],
    [{ path: "none.txt", old_text: "y", new_text: "z" }, /no such file/],
    [{ path: "old.txt", old_text: "caf", new_text: "z" }, /not UTF-8/],
    [{ path: "../secret.txt", old_text: "TOP", new_text: "z" }, /only visible files/],
  ] as const) {
    const { summary, outcome, result } = await approveAll(tools, "edit_file", args);
    assert.equal(summary, undefined);
    assert.equal(outcome, "failed");
    assert.match(result, reason);
  }
  assert.equal(readFileSync(file, "utf8"), "x = 1\nx = 1\ny\n");
  assert.equal(readFileSync(join(outside, "secret.txt"), "utf8"), "TOP-SECRET");
});

test("undo takes back changes one by one, byte for byte, also after a restart", async (t) => {
  const { outside, root, tools } = workspace(t);
  const file = join(root, "a.bin");
  const original = Buffer.from([0xff, 0x00, 0x41, 0x0d, 0x0a]);
  writeFileSync(file, original);
  await approveAll(tools, "write_file", { path: "a.bin", content: "one" });
  await approveAll(tools, "edit_file", { path: "a.bin", old_text: "one", new_text: "two" });
  await approveAll(tools, "write_file", { path: "new.txt", content: "made by the AI" });

  const afterRestart = new UndoLog(join(outside, "undo"));
  assert.equal(afterRestart.undo()?.outcome, "removed");
  assert.equal(existsSync(join(root, "new.txt")), false);
  assert.equal(afterRestart.undo()?.outcome, "restored");
  assert.equal(readFileSync(file, "utf8"), "one");
  assert.equal(afterRestart.undo()?.outcome, "restored");
  assert.deepEqual(readFileSync(file), original);
  assert.equal(afterRestart.undo(), null);
});

test("undo never touches a file that the person changed afterwards", async (t) => {
  const { root, tools, undo } = workspace(t);
  const file = join(root, "a.txt");
  writeFileSync(file, "before");
  await approveAll(tools, "write_file", { path: "a.txt", content: "by the AI" });
  writeFileSync(file, "by the person");
  const undone = undo.undo();
  assert.ok(undone?.outcome === "changed-since" && undone.copy);
  assert.equal(readFileSync(undone.copy, "utf8"), "before");
  assert.equal(readFileSync(file, "utf8"), "by the person");
  rmSync(file);
  assert.equal(undo.undo()?.outcome, "changed-since");
});

test("a file is not written when its old version cannot be kept", async (t) => {
  const { outside, root, tools } = workspace(t);
  writeFileSync(join(outside, "undo"), "a file where the folder should be");
  writeFileSync(join(root, "a.txt"), "before");
  await approveAll(tools, "write_file", { path: "a.txt", content: "after" });
  assert.equal(readFileSync(join(root, "a.txt"), "utf8"), "before");
});
