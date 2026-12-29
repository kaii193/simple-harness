import { lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { defineTool, object, Risk, type Tool, ToolError } from "../../src/index.ts";
import type { Text } from "../text/en.ts";
import type { Workspace } from "../workspace/workspace.ts";
import { type DiffRow, diffRows } from "./diff.ts";
import { printableLine } from "./printable.ts";

const MAX_FILE_CHARS = 50_000;
const MAX_LISTED_FILES = 500;
const MAX_SHOWN_ROWS = 40;
const MAX_ROW_CHARS = 300;
const WINDOWS_DEVICE = /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i;

const path = { type: "string", minLength: 1, maxLength: 300, description: "Path relative to the workspace, such as notes/a.txt" } as const;

export function fileTools(workspace: Workspace, { approvals: text }: Text): Tool[] {
  return [
    defineTool({
      name: "list_files",
      description: "List every file in the workspace.",
      parameters: object({}),
      run: () => listFiles(workspace.root),
    }),
    defineTool({
      name: "read_file",
      description: "Read one text file in the workspace.",
      parameters: object({ path }, ["path"]),
      run: (args) => readText(locate(workspace.root, args.path)),
    }),
    defineTool({
      name: "write_file",
      description: "Create a text file in the workspace, or replace its whole content.",
      parameters: object({ path, content: { type: "string", maxLength: MAX_FILE_CHARS } }, ["path", "content"]),
      risk: Risk.Sensitive,
      summary: (args) => describeWrite(workspace.root, args.path, args.content, text),
      run(args) {
        const target = locate(workspace.root, args.path);
        if (isFolder(target)) throw new ToolError("this path is a folder");
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, args.content, "utf8");
        return { path: args.path, characters: args.content.length };
      },
    }),
  ];
}

function locate(root: string, requested: string): string {
  const segments = requested.split(/[\\/]/);
  const isUnsafe = isAbsolute(requested) || /[:\0]/.test(requested)
    || segments.some((segment) => segment.startsWith(".") || WINDOWS_DEVICE.test(segment));
  if (isUnsafe) throw new ToolError("only visible files inside the workspace can be used");

  const real = realLocation(resolve(root, requested));
  const inside = relative(root, real);
  const escapes = isAbsolute(inside) || inside.split(sep).some((segment) => segment.startsWith("."));
  if (escapes) throw new ToolError("only visible files inside the workspace can be used");
  return real;
}

function realLocation(target: string): string {
  if (!lstatSync(target, { throwIfNoEntry: false })) return join(realLocation(dirname(target)), basename(target));
  try {
    return realpathSync.native(target);
  } catch {
    throw new ToolError("this path cannot be opened");
  }
}

function isFolder(target: string): boolean {
  return statSync(target, { throwIfNoEntry: false })?.isDirectory() ?? false;
}

function readText(target: string): string {
  const stats = statSync(target, { throwIfNoEntry: false });
  if (!stats?.isFile()) throw new ToolError("no such file");
  const tooLong = new ToolError(`the file is longer than ${MAX_FILE_CHARS} characters`);
  if (stats.size > MAX_FILE_CHARS * 4) throw tooLong;
  const text = readFileSync(target, "utf8");
  if (text.includes("\0")) throw new ToolError("this is not a text file");
  if (JSON.stringify(text).length > MAX_FILE_CHARS) throw tooLong;
  return text;
}

function listFiles(root: string): { files: string[]; complete: boolean } {
  const files: string[] = [];
  const folders = [root];
  for (let folder = folders.pop(); folder; folder = folders.pop()) {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      if (entry.name.startsWith(".")) continue;
      const full = join(folder, entry.name);
      if (entry.isDirectory()) folders.push(full);
      if (!entry.isFile()) continue;
      if (files.length === MAX_LISTED_FILES) return { files, complete: false };
      files.push(relative(root, full).replaceAll(sep, "/"));
    }
  }
  return { files: files.sort(), complete: true };
}

function describeWrite(root: string, requested: string, content: string, text: Text["approvals"]): string {
  const rows = diffRows(currentText(root, requested), content);
  return [
    `${describeTarget(root, requested, text)} (${text.characters(content.length)})`,
    ...rows.slice(0, MAX_SHOWN_ROWS).map((row) => describeRow(row, text)),
    ...(rows.length > MAX_SHOWN_ROWS ? [text.more(rows.length - MAX_SHOWN_ROWS)] : []),
    text.write,
  ].join("\n");
}

function describeRow({ mark, line, text: content }: DiffRow, text: Text["approvals"]): string {
  const rest = content.length - MAX_ROW_CHARS;
  return `${String(line).padStart(4)} ${mark} ${printableLine(content.slice(0, MAX_ROW_CHARS))}${rest > 0 ? text.cut(rest) : ""}`;
}

function currentText(root: string, requested: string): string {
  try {
    return readText(locate(root, requested));
  } catch {
    return "";
  }
}

function describeTarget(root: string, requested: string, text: Text["approvals"]): string {
  const name = printableLine(requested);
  try {
    const existing = statSync(locate(root, requested), { throwIfNoEntry: false });
    return existing ? text.replace(name, existing.size) : text.create(name);
  } catch {
    return text.badPath(name);
  }
}
