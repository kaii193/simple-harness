import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineTool, object, Risk, type Tool, ToolError } from "../../src/index.ts";
import { runInLightShell } from "../sandbox/light-shell.ts";
import { runInLinux } from "../sandbox/linux-shell.ts";
import type { Finished } from "../sandbox/run-program.ts";
import type { Text } from "../text/en.ts";
import { copyVisibleFiles } from "../workspace/visible-copy.ts";
import type { Workspace } from "../workspace/workspace.ts";
import { printable } from "./printable.ts";

const TOOL_TIMEOUT_MS = 150_000;
const LIGHT_TIMEOUT_MS = 30_000;
const NOT_FOUND = 127;
const MISSING_PROGRAM = /: command not (found|available)/m;

export interface Shells {
  light: typeof runInLightShell;
  linux: typeof runInLinux;
}

export function sandboxTools(workspace: Workspace, { approvals: text }: Text, shells: Shells = { light: runInLightShell, linux: runInLinux }): Tool[] {
  return [defineTool({
    name: "run_command",
    description: "Run a bash command in a sandbox that starts in a copy of the workspace, without node_modules. No internet. "
      + "It has grep, sed, awk, jq, find, sort, sqlite3 and similar, python3 with its standard library only, and js-exec for JavaScript, 10 seconds each. Other programs are usually missing. "
      + "Changes to files are thrown away after each command: use write_file or edit_file to keep one.",
    parameters: object({ command: { type: "string", minLength: 1, maxLength: 2_000 } }, ["command"]),
    risk: Risk.Sensitive,
    idempotent: true,
    timeoutMs: TOOL_TIMEOUT_MS,
    summary: ({ command }) => text.runCommand(printable(command)),
    async run({ command }, { signal }) {
      const folder = realpathSync.native(mkdtempSync(join(tmpdir(), "bento-sandbox-")));
      const files = join(folder, "files");
      const commandFile = join(folder, "command.sh");
      const removeCopy = () => rmSync(folder, { recursive: true, force: true, maxRetries: 5 });
      process.once("exit", removeCopy);
      try {
        mkdirSync(files);
        copyVisibleFiles(workspace.root, files);
        writeFileSync(commandFile, command);
        const light = await shells.light(files, commandFile, AbortSignal.any([signal, AbortSignal.timeout(LIGHT_TIMEOUT_MS)]));
        const result = needsRealProgram(light) ? await shells.linux(files, commandFile, signal) ?? light : light;
        if (!result) throw new ToolError("the sandbox gave no result; the command may be too slow");
        return { ...result };
      } finally {
        process.off("exit", removeCopy);
        removeCopy();
      }
    },
  })];
}

function needsRealProgram(result: Finished | null): boolean {
  return !result || result.exitCode === NOT_FOUND || MISSING_PROGRAM.test(result.output);
}
