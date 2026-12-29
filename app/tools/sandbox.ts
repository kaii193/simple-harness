import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineTool, object, Risk, type Tool, ToolError } from "../../src/index.ts";
import type { Text } from "../text/en.ts";
import { copyVisibleFiles } from "../workspace/visible-copy.ts";
import type { Workspace } from "../workspace/workspace.ts";
import { printable } from "./printable.ts";

const MAX_SECONDS = 100;
const TOOL_TIMEOUT_MS = (MAX_SECONDS + 20) * 1_000;
const MAX_KEPT_CHARS = 10_000;
const DOCKER_FAILED = 125;
const START = `cp -R /source/. /workspace/ && exec timeout ${MAX_SECONDS} sh -c "$1"`;

export function sandboxTools(workspace: Workspace, image: string, { approvals: text }: Text, docker = "docker"): Tool[] {
  return [defineTool({
    name: "run_command",
    description: `Run a shell command in an empty Linux container (${image}) that starts in a copy of the workspace, without node_modules. `
      + `No internet, ${MAX_SECONDS} seconds at most. Changes to files are thrown away: use write_file or edit_file to keep one.`,
    parameters: object({ command: { type: "string", minLength: 1, maxLength: 2_000 } }, ["command"]),
    risk: Risk.Sensitive,
    idempotent: true,
    timeoutMs: TOOL_TIMEOUT_MS,
    summary: ({ command }) => text.runCommand(printable(command)),
    async run({ command }, { signal }) {
      const copy = realpathSync.native(mkdtempSync(join(tmpdir(), "bento-sandbox-")));
      try {
        copyVisibleFiles(workspace.root, copy);
        const { exitCode, output } = await runIn(docker, image, copy, command, signal);
        if (exitCode === DOCKER_FAILED) throw new ToolError(`the sandbox could not start; the user must check that Docker is running and has the image ${image}`);
        return { exitCode, output };
      } finally {
        rmSync(copy, { recursive: true, force: true });
      }
    },
  })];
}

function runIn(docker: string, image: string, source: string, command: string, signal: AbortSignal): Promise<{ exitCode: number; output: string }> {
  const name = `bento-${randomUUID()}`;
  const user = process.getuid && process.getgid ? `${process.getuid()}:${process.getgid()}` : "1000:1000";
  const child = spawn(docker, [
    "run", "--rm", "--name", name, "--pull", "never", "--network", "none", "--read-only", "--cap-drop", "ALL",
    "--security-opt", "no-new-privileges", "--pids-limit", "128", "--memory", "1g", "--memory-swap", "1g", "--cpus", "1",
    "--user", user, "--env", "HOME=/tmp", "--tmpfs", "/tmp:size=64m,mode=1777", "--tmpfs", "/workspace:exec,size=256m,mode=1777",
    "--mount", `type=bind,"source=${source}",target=/source,readonly`, "--workdir", "/workspace",
    "--entrypoint", "sh", image, "-c", START, "sh", command,
  ], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  const output = new KeptOutput();
  child.stdout.setEncoding("utf8").on("data", (piece: string) => output.add(piece));
  child.stderr.setEncoding("utf8").on("data", (piece: string) => output.add(piece));
  const stop = () => void spawn(docker, ["rm", "--force", name], { stdio: "ignore", windowsHide: true }).on("error", () => {});
  signal.addEventListener("abort", stop, { once: true });
  return new Promise((resolve, reject) => {
    child.on("error", () => reject(new ToolError("the sandbox could not start; the user must install Docker")));
    child.on("close", (code) => {
      signal.removeEventListener("abort", stop);
      resolve({ exitCode: code ?? DOCKER_FAILED, output: output.text() });
    });
  });
}

class KeptOutput {
  #start = "";
  #end = "";
  #dropped = 0;

  add(piece: string): void {
    const room = MAX_KEPT_CHARS - this.#start.length;
    this.#start += piece.slice(0, room);
    const end = this.#end + piece.slice(room);
    this.#dropped += Math.max(0, end.length - MAX_KEPT_CHARS);
    this.#end = end.slice(-MAX_KEPT_CHARS);
  }

  text(): string {
    return this.#dropped ? `${this.#start}\n[${this.#dropped} characters left out]\n${this.#end}` : this.#start + this.#end;
  }
}
