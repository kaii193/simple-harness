import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { Harness, ScriptedModel } from "../src/index.ts";
import { en } from "../app/text/en.ts";
import { sandboxTools } from "../app/tools/sandbox.ts";
import { copyVisibleFiles } from "../app/workspace/visible-copy.ts";
import { Workspace } from "../app/workspace/workspace.ts";

const IMAGE = "alpine:latest";
const hasImage = spawnSync("docker", ["image", "inspect", IMAGE], { stdio: "ignore", timeout: 5_000 }).status === 0;

function folder(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), "sandbox test,"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "sub"));
  mkdirSync(join(root, "node_modules"));
  for (const name of ["a.txt", ".env", "sub/b.txt", "node_modules/big.js"]) writeFileSync(join(root, name), `in ${name}`);
  return root;
}

async function run(root: string, command: string, docker?: string) {
  const model = new ScriptedModel([[["run_command", { command }]], "end"]);
  const harness = new Harness({ model, tools: sandboxTools(new Workspace(root, "."), IMAGE, en, docker) });
  const asked = await harness.run("go", { actor: "me" });
  assert.match(asked.approval!.summary, /in the sandbox/);
  await harness.answer(asked.sessionId, asked.approval!.id, true, { actor: "me" });
  return JSON.parse(model.requests[1]!.messages.at(-1)!.content);
}

test("hidden files and node_modules are not copied for the sandbox", (t) => {
  const root = folder(t);
  const copy = join(root, ".copy");
  copyVisibleFiles(root, copy);
  assert.deepEqual(readdirSync(copy, { recursive: true }).map(String).sort(), ["a.txt", "sub", join("sub", "b.txt")]);
});

test("a computer without Docker gets a clear reason", async (t) => {
  const { outcome, result } = await run(folder(t), "ls", "no-such-docker.exe");
  assert.deepEqual([outcome, result], ["failed", "the sandbox could not start; the user must install Docker"]);
});

test("a command sees the visible files and cannot change them, see secrets or reach the internet", { skip: !hasImage }, async (t) => {
  const root = folder(t);
  const script = `cat a.txt sub/b.txt; ls -A; echo changed > a.txt && cat a.txt; id -u; touch /etc/x; wget -T 2 -q -O- http://1.1.1.1; echo "end 'quoted'"; exit 3`;
  const { outcome, result } = await run(root, script);
  assert.equal(outcome, "done");
  assert.equal(result.exitCode, 3);
  assert.match(result.output, /in a\.txtin sub\/b\.txt/);
  assert.match(result.output, /changed\n(?!0\n)\d+\n/);
  assert.match(result.output, /Read-only file system/);
  assert.match(result.output, /unreachable|bad address|download timed out/);
  assert.match(result.output, /end 'quoted'/);
  assert.doesNotMatch(result.output, /\.env|node_modules/);
  assert.equal(readFileSync(join(root, "a.txt"), "utf8"), "in a.txt");
  assert.ok(existsSync(join(root, ".env")));
});
