import { readFileSync } from "node:fs";
import { CANNOT_START } from "./light-shell-codes.ts";

const [root = "", commandFile = ""] = process.argv.slice(2);

async function loaded() {
  try {
    return await import("just-bash");
  } catch {
    process.exit(CANNOT_START);
  }
}

const { Bash, OverlayFs } = await loaded();
const fs = new OverlayFs({ root, mountPoint: "/workspace" });
const { stdout, stderr, exitCode } = await new Bash({ fs, cwd: "/workspace", python: true, javascript: true, executionLimitProfile: "hardened" }).exec(readFileSync(commandFile, "utf8"));
process.stdout.write(stdout);
process.stderr.write(stderr);
process.exitCode = exitCode;
