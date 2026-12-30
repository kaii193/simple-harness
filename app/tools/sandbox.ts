import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineTool, object, Risk, type Tool, ToolError } from "../../src/index.ts";
import { runInLightShell } from "../sandbox/light-shell.ts";
import { runInLinux } from "../sandbox/linux-shell.ts";
import { runOnComputer } from "../sandbox/real-program.ts";
import type { Finished } from "../sandbox/run-program.ts";
import type { Text } from "../text/en.ts";
import { copyVisibleFiles } from "../workspace/visible-copy.ts";
import type { Workspace } from "../workspace/workspace.ts";
import { printable, printableLine } from "./printable.ts";

const TOOL_TIMEOUT_MS = 150_000;
const PROGRAM_TIMEOUT_MS = 300_000;
const LIGHT_TIMEOUT_MS = 30_000;
const NOT_FOUND = 127;
const MISSING_PROGRAM = /: command not (found|available)/m;
const NO_RESULT = "the sandbox gave no result; the command may be too slow";
const METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"] as const;
const SYSTEM = process.platform === "win32" ? "Windows, cmd.exe" : process.platform;
const command = { type: "string", minLength: 1, maxLength: 2_000 } as const;

export interface Shells {
  light: typeof runInLightShell;
  linux: typeof runInLinux;
  computer: typeof runOnComputer;
}

const REAL_SHELLS: Shells = { light: runInLightShell, linux: runInLinux, computer: runOnComputer };

export function sandboxTools(workspace: Workspace, { approvals: text }: Text, shells: Shells = REAL_SHELLS): Tool[] {
  return [
    defineTool({
      name: "run_command",
      description: "Run a bash command in a sandbox that starts in a copy of the workspace, without node_modules. No internet. "
        + "It has grep, sed, awk, jq, find, sort, sqlite3 and similar, python3 with its standard library only, and js-exec for JavaScript, 10 seconds each. "
        + "Changes to files are thrown away after each command: use write_file or edit_file to keep one. "
        + "Prefer this tool. For the internet use run_online_command; for git, npm and other installed programs use run_program.",
      parameters: object({ command }, ["command"]),
      risk: Risk.Personal,
      idempotent: true,
      timeoutMs: TOOL_TIMEOUT_MS,
      summary: (args) => text.runCommand(printable(args.command)),
      run: (args, { signal }) => onCopy(workspace, args.command, async (files, commandFile) => {
        const light = await shells.light(files, commandFile, withinLightLimit(signal));
        return needsRealProgram(light) ? await shells.linux(files, commandFile, signal) ?? light : light;
      }),
    }),
    defineTool({
      name: "run_online_command",
      description: "Like run_command, but curl can reach the given sites, localhost too. For checking an API. "
        + "Every site the command calls must be in sites, and every HTTP method it uses in methods. Never send the user's files or keys unless they asked for it.",
      parameters: object({
        command,
        sites: { type: "array", maxItems: 5, items: { type: "string", minLength: 1, maxLength: 300, description: "Such as https://api.example.com or http://localhost:3000" } },
        methods: { type: "array", maxItems: METHODS.length, items: { type: "string", enum: METHODS } },
      }, ["command", "sites", "methods"]),
      risk: Risk.Irreversible,
      idempotent: false,
      timeoutMs: TOOL_TIMEOUT_MS,
      summary: (args) => text.runOnline(args.sites.map((site) => originOf(site) ?? text.badSite(printableLine(site))), args.methods, printable(args.command)),
      run(args, { signal }) {
        const origins = args.sites.map((site) => originOf(site));
        if (!origins.length || !args.methods.length) throw new ToolError("give at least one site and one method");
        if (!origins.every((origin) => origin !== null)) throw new ToolError("every site must be a full http or https address");
        return onCopy(workspace, args.command, (files, commandFile) => shells.light(files, commandFile, withinLightLimit(signal), { origins, methods: args.methods }));
      },
    }),
    defineTool({
      name: "run_program",
      description: `Run a command with the programs installed on the user's computer (${SYSTEM}), in the real workspace folder, such as git, npm, node or python with packages. `
        + "It is not a sandbox and its changes stay. One line only. No questions can be answered while it runs, and it stops after 5 minutes, so do not start servers with it. Use it only when run_command cannot do the job.",
      parameters: object({ command }, ["command"]),
      risk: Risk.Irreversible,
      idempotent: false,
      timeoutMs: PROGRAM_TIMEOUT_MS,
      summary: (args) => text.runProgram(workspace.root, printable(args.command)),
      async run(args, { signal }) {
        if (/[\r\n]/.test(args.command.trim())) throw new ToolError("the command must be one line; join steps with &&");
        const result = await shells.computer(args.command.trim(), workspace.root, signal);
        if (!result) throw new ToolError("the program could not start or was stopped");
        return { ...result };
      },
    }),
  ];
}

async function onCopy(workspace: Workspace, script: string, run: (files: string, commandFile: string) => Promise<Finished | null>): Promise<Finished> {
  const folder = realpathSync.native(mkdtempSync(join(tmpdir(), "bento-sandbox-")));
  const files = join(folder, "files");
  const commandFile = join(folder, "command.sh");
  const removeCopy = () => rmSync(folder, { recursive: true, force: true, maxRetries: 5 });
  process.once("exit", removeCopy);
  try {
    mkdirSync(files);
    copyVisibleFiles(workspace.root, files);
    writeFileSync(commandFile, script);
    const result = await run(files, commandFile);
    if (!result) throw new ToolError(NO_RESULT);
    return { ...result };
  } finally {
    process.off("exit", removeCopy);
    removeCopy();
  }
}

function withinLightLimit(signal: AbortSignal): AbortSignal {
  return AbortSignal.any([signal, AbortSignal.timeout(LIGHT_TIMEOUT_MS)]);
}

function originOf(site: string): string | null {
  const url = URL.parse(site);
  return url && (url.protocol === "https:" || url.protocol === "http:") ? url.origin : null;
}

function needsRealProgram(result: Finished | null): boolean {
  return !result || result.exitCode === NOT_FOUND || MISSING_PROGRAM.test(result.output);
}
