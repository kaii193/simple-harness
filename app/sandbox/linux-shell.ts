import { type Finished, runProgram } from "./run-program.ts";

const MAX_SECONDS = 100;
const FIND_MS = 30_000;
const DOCKER_SYSTEM = /^docker-desktop/;
const START = `ulimit -v 4000000 -f 512000; cp -R /source/. /workspace/ && exec timeout ${MAX_SECONDS} bash /command.sh`;
const WALLS = [
  "--unshare-all", "--die-with-parent", "--new-session", "--cap-drop", "ALL", "--clearenv",
  "--setenv", "PATH", "/usr/local/bin:/usr/bin:/bin", "--setenv", "HOME", "/tmp", "--setenv", "LANG", "C.UTF-8",
  "--ro-bind", "/usr", "/usr", "--symlink", "usr/bin", "/bin", "--symlink", "usr/lib", "/lib", "--symlink", "usr/lib64", "/lib64",
  "--ro-bind-try", "/etc/alternatives", "/etc/alternatives", "--ro-bind-try", "/etc/ld.so.cache", "/etc/ld.so.cache",
  "--proc", "/proc", "--dev", "/dev", "--size", "64000000", "--tmpfs", "/tmp", "--size", "256000000", "--tmpfs", "/workspace",
];

type Launcher = readonly string[];

let found: Promise<Launcher | null> | undefined;

export async function runInLinux(files: string, commandFile: string, signal: AbortSignal): Promise<Finished | null> {
  found ??= findLauncher();
  const launcher = await found;
  if (!launcher) return null;
  const [source, command] = await Promise.all([files, commandFile].map((path) => pathInside(launcher, path)));
  if (!source || !command) return null;
  return run([...launcher, "bwrap", ...WALLS, "--ro-bind", source, "/source", "--ro-bind", command, "/command.sh",
    "--chdir", "/workspace", "bash", "-c", START], signal);
}

async function findLauncher(): Promise<Launcher | null> {
  if (process.platform === "linux") return await canIsolate([]) ? [] : null;
  const mayUseWsl = process.platform === "win32" && process.env.SANDBOX_WSL?.trim().toLowerCase() === "on";
  if (!mayUseWsl) return null;
  const listed = await runProgram("wsl.exe", ["--list", "--quiet"], AbortSignal.timeout(FIND_MS));
  if (listed?.exitCode !== 0) return null;
  for (const name of listed.output.split(/\r?\n/).map((line) => line.trim())) {
    if (!name || DOCKER_SYSTEM.test(name)) continue;
    const launcher = ["wsl.exe", "--distribution", name, "--user", "nobody", "--cd", "/", "--exec"];
    if (await canIsolate(launcher)) return launcher;
  }
  return null;
}

async function canIsolate(launcher: Launcher): Promise<boolean> {
  const tried = await run([...launcher, "bwrap", ...WALLS, "bash", "-c", "exit 0"], AbortSignal.timeout(FIND_MS));
  return tried?.exitCode === 0;
}

async function pathInside(launcher: Launcher, path: string): Promise<string | null> {
  if (!launcher.length) return path;
  const answer = await run([...launcher, "wslpath", "-u", path.replaceAll("\\", "/")], AbortSignal.timeout(FIND_MS));
  return answer?.exitCode === 0 ? answer.output.trim() : null;
}

function run([program = "", ...args]: Launcher, signal: AbortSignal): Promise<Finished | null> {
  return runProgram(program, args, signal);
}
