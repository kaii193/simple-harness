import { fileURLToPath } from "node:url";
import { CANNOT_START } from "./light-shell-codes.ts";
import { type Finished, runProgram } from "./run-program.ts";

const MAX_MEMORY_MB = 512;
const HERE = fileURLToPath(new URL(".", import.meta.url));
const CHILD = fileURLToPath(new URL("./light-shell-child.ts", import.meta.url));
const PACKAGES = fileURLToPath(new URL("../../node_modules/", import.meta.url));

export async function runInLightShell(files: string, commandFile: string, signal: AbortSignal): Promise<Finished | null> {
  const readable = [HERE, PACKAGES, files, commandFile].map((path) => `--allow-fs-read=${path}`);
  const result = await runProgram(process.execPath,
    ["--permission", "--allow-worker", ...readable, `--max-old-space-size=${MAX_MEMORY_MB}`, "--no-warnings", CHILD, files, commandFile], signal);
  return result?.exitCode === CANNOT_START ? null : result;
}
