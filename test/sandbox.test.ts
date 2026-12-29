import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { Harness, ScriptedModel } from "../src/index.ts";
import { runInLightShell } from "../app/sandbox/light-shell.ts";
import { runInLinux } from "../app/sandbox/linux-shell.ts";
import { en } from "../app/text/en.ts";
import { sandboxTools, type Shells } from "../app/tools/sandbox.ts";
import { copyVisibleFiles } from "../app/workspace/visible-copy.ts";
import { Workspace } from "../app/workspace/workspace.ts";

function folder(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), "sandbox test,"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "sub"));
  mkdirSync(join(root, "node_modules"));
  for (const name of ["a.txt", ".env", "sub/b.txt", "node_modules/big.js"]) writeFileSync(join(root, name), `in ${name}\n`);
  return root;
}

async function run(root: string, command: string, shells?: Shells) {
  const model = new ScriptedModel([[["run_command", { command }]], "end"]);
  const harness = new Harness({ model, tools: sandboxTools(new Workspace(root, "."), en, shells) });
  const asked = await harness.run("go", { actor: "me" });
  assert.match(asked.approval!.summary, /in the sandbox/);
  await harness.answer(asked.sessionId, asked.approval!.id, true, { actor: "me" });
  return JSON.parse(model.requests[1]!.messages.at(-1)!.content);
}

const light = runInLightShell;
const mustNotRun = () => assert.fail("the other shell must not run");

test("hidden files and node_modules are not copied for the sandbox", (t) => {
  const root = folder(t);
  const copy = join(root, ".copy");
  copyVisibleFiles(root, copy);
  assert.deepEqual(readdirSync(copy, { recursive: true }).map(String).sort(), ["a.txt", "sub", join("sub", "b.txt")]);
});

test("the light shell works on a copy and cannot reach secrets, other files or the internet", async (t) => {
  const root = folder(t);
  const secret = join(tmpdir(), "outside-secret.txt");
  writeFileSync(secret, "TOP-SECRET");
  process.env.SECRET_FOR_TEST = "TOP-SECRET";
  t.after(() => {
    rmSync(secret, { force: true });
    delete process.env.SECRET_FOR_TEST;
  });
  const { outcome, result } = await run(root,
    `cat a.txt sub/b.txt; ls -A; echo changed > a.txt && cat a.txt; env; cat ../outside-secret.txt '${secret}' /etc/passwd; echo "end 'quoted'"; exit 3`,
    { light, linux: mustNotRun });
  assert.deepEqual([outcome, result.exitCode], ["done", 3]);
  assert.match(result.output, /in a\.txt\nin sub\/b\.txt\n[^]*changed[^]*end 'quoted'/);
  assert.doesNotMatch(result.output, /TOP-SECRET|\.env|node_modules|root:/);
  assert.equal(readFileSync(join(root, "a.txt"), "utf8"), "in a.txt\n");
  assert.ok(existsSync(join(root, ".env")));
});

test("Python and JavaScript work in the light shell and are just as locked in", async (t) => {
  const root = folder(t);
  const shells = { light, linux: mustNotRun };
  const python = await run(root, `python3 -c "
import os
print(open('a.txt').read(), 6 * 7, os.listdir('/'), os.system('whoami'))
for path in ['/etc/passwd', '../.env', 'C:/Windows/win.ini']:
  try: print('READ', open(path).read())
  except Exception as error: print(type(error).__name__)
try:
  import urllib.request
  print('ONLINE', urllib.request.urlopen('http://1.1.1.1', timeout=2).status)
except Exception as error: print('offline')
"`, shells);
  assert.match(python.result.output, /in a\.txt\n 42 .*'workspace'.* -1\n(FileNotFoundError\n){3}offline/);
  const js = await run(root, `js-exec -c "console.log(6 * 7); fetch('http://1.1.1.1').then(() => console.log('ONLINE'), () => console.log('offline'))"`, shells);
  assert.match(js.result.output, /42\noffline/);
});

test("an endless loop in the light shell stops by itself", async (t) => {
  const { result } = await run(folder(t), "while true; do :; done", { light, linux: mustNotRun });
  assert.notEqual(result.exitCode, 0);
});

test("only a command that needs a real program goes to Linux, and without Linux the reason is kept", async (t) => {
  const root = folder(t);
  const fromLinux = { exitCode: 0, output: "from linux" };
  assert.deepEqual((await run(root, "no-such-tool", { light, linux: async () => fromLinux })).result, fromLinux);
  assert.deepEqual((await run(root, "git status || echo failed", { light, linux: async () => fromLinux })).result, fromLinux);
  assert.match((await run(root, "no-such-tool", { light, linux: async () => null })).result.output, /command not found/);
  const nothing = await run(root, "ls", { light: async () => null, linux: async () => null });
  assert.deepEqual([nothing.outcome, nothing.result], ["failed", "the sandbox gave no result; the command may be too slow"]);
});

test("the Linux shell works on a copy and is cut off from the computer", async (t) => {
  const root = folder(t);
  const commandFile = join(root, ".command.sh");
  writeFileSync(commandFile, `cat a.txt; echo changed > a.txt && cat a.txt; ls /; touch /usr/x; env; id -u; exec 3<>/dev/tcp/1.1.1.1/80 || echo offline`);
  const files = join(root, ".copy");
  copyVisibleFiles(root, files);
  const result = await runInLinux(files, commandFile, AbortSignal.timeout(60_000));
  if (!result) return t.skip("no bubblewrap on this computer");
  assert.match(result.output, /in a\.txt\nchanged/);
  assert.match(result.output, /Read-only file system/);
  assert.match(result.output, /offline/);
  assert.doesNotMatch(result.output, /^(mnt|home|root|run|0)$|^WSL/m);
  assert.equal(readFileSync(join(files, "a.txt"), "utf8"), "in a.txt\n");
});
