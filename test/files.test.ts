import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { vi } from "../app/text/vi.ts";
import { Workspace } from "../app/workspace/workspace.ts";
import { fileTools } from "../app/tools/files.ts";
import { Harness, ScriptedModel } from "../src/index.ts";

const an = { actor: "an" };

function workspace(t: TestContext) {
  const outside = mkdtempSync(join(tmpdir(), "harness-files-"));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  const root = join(outside, "workspace");
  const tools = fileTools(new Workspace(root, "."), vi);
  writeFileSync(join(outside, "secret.txt"), "TOP-SECRET");
  return { outside, root, tools };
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
