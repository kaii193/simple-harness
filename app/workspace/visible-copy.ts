import { copyFileSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { ToolError } from "../../src/index.ts";

const MAX_FILES = 5_000;
const MAX_BYTES = 100_000_000;
const LEFT_OUT = new Set(["node_modules"]);

export function copyVisibleFiles(from: string, to: string): void {
  let files = 0;
  let bytes = 0;
  const folders = [""];
  for (let folder = folders.pop(); folder !== undefined; folder = folders.pop()) {
    mkdirSync(join(to, folder), { recursive: true });
    for (const entry of readdirSync(join(from, folder), { withFileTypes: true })) {
      if (entry.name.startsWith(".") || LEFT_OUT.has(entry.name)) continue;
      const path = join(folder, entry.name);
      if (entry.isDirectory()) folders.push(path);
      if (!entry.isFile()) continue;
      files += 1;
      bytes += statSync(join(from, path)).size;
      if (files > MAX_FILES || bytes > MAX_BYTES) throw new ToolError("the workspace is too large for the sandbox (5,000 files, 100 MB)");
      copyFileSync(join(from, path), join(to, path));
    }
  }
}
