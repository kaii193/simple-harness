import { spawn, spawnSync } from "node:child_process";
import { type Finished, KeptOutput, KILLED } from "./run-program.ts";

const IS_WINDOWS = process.platform === "win32";
const PASSED_ON: ReadonlySet<string> = new Set([
  "PATH", "PATHEXT", "SYSTEMROOT", "SYSTEMDRIVE", "WINDIR", "COMSPEC", "OS", "TEMP", "TMP", "TMPDIR", "HOME", "HOMEDRIVE", "HOMEPATH",
  "USERPROFILE", "USERNAME", "USER", "SHELL", "LANG", "APPDATA", "LOCALAPPDATA", "PROGRAMDATA", "PROGRAMFILES", "PROGRAMFILES(X86)",
  "PROCESSOR_ARCHITECTURE", "NUMBER_OF_PROCESSORS", "SSH_AUTH_SOCK",
]);

export function runOnComputer(command: string, folder: string, signal: AbortSignal): Promise<Finished | null> {
  if (signal.aborted) return Promise.resolve(null);
  const child = spawn(command, { shell: true, cwd: folder, stdio: ["ignore", "pipe", "pipe"], windowsHide: true, detached: !IS_WINDOWS, env: { ...withoutAppKeys(process.env), GIT_TERMINAL_PROMPT: "0" } });
  const output = new KeptOutput();
  child.stdout.setEncoding("utf8").on("data", (piece: string) => output.add(piece));
  child.stderr.setEncoding("utf8").on("data", (piece: string) => output.add(piece));
  return new Promise((resolve) => {
    const stop = () => stopWithChildren(child.pid);
    const interrupt = () => {
      stop();
      finish(null);
    };
    const finish = (result: Finished | null) => {
      signal.removeEventListener("abort", interrupt);
      process.off("exit", stop);
      resolve(result);
    };
    signal.addEventListener("abort", interrupt, { once: true });
    process.once("exit", stop);
    child.on("error", () => finish(null));
    child.on("close", (code) => finish({ exitCode: code ?? KILLED, output: output.text() }));
  });
}

function withoutAppKeys(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([name]) => PASSED_ON.has(name.toUpperCase())));
}

function stopWithChildren(pid: number | undefined): void {
  if (pid === undefined) return;
  if (IS_WINDOWS) {
    spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    return;
  }
}
