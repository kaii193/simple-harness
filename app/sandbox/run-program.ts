import { spawn } from "node:child_process";

export interface Finished {
  exitCode: number;
  output: string;
}

const MAX_KEPT_CHARS = 10_000;
export const KILLED = 137;
const PASSED_ON = ["PATH", "Path", "SystemRoot", "SystemDrive", "TEMP", "TMP", "USERPROFILE", "LOCALAPPDATA"];

export function runProgram(command: string, args: readonly string[], signal: AbortSignal): Promise<Finished | null> {
  const env = Object.fromEntries(PASSED_ON.flatMap((key) => process.env[key] === undefined ? [] : [[key, process.env[key]]]));
  const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true, signal, killSignal: "SIGKILL", env: { ...env, WSL_UTF8: "1" } });
  const output = new KeptOutput();
  child.stdout.setEncoding("utf8").on("data", (piece: string) => output.add(piece));
  child.stderr.setEncoding("utf8").on("data", (piece: string) => output.add(piece));
  return new Promise((resolve) => {
    child.on("error", () => resolve(null));
    child.on("close", (code) => resolve({ exitCode: code ?? KILLED, output: output.text() }));
  });
}

export class KeptOutput {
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
