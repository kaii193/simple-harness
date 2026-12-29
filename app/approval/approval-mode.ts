import { existsSync, readFileSync, writeFileSync } from "node:fs";

export const MODES = ["ask", "safe", "all"] as const;
export type Mode = (typeof MODES)[number];

export const ALWAYS_ASK: ReadonlySet<string> = new Set(["remember", "forget", "run_online_command", "run_program"]);
const SAFE_TOOLS: ReadonlySet<string> = new Set(["write_file", "edit_file", "run_command"]);

export class ApprovalMode {
  readonly #path: string;
  #current: Mode;

  constructor(path: string) {
    this.#path = path;
    this.#current = savedIn(path);
  }

  get current(): Mode {
    return this.#current;
  }

  use(mode: Mode): void {
    this.#current = mode;
    writeFileSync(this.#path, JSON.stringify({ mode: mode === "all" ? "ask" : mode }), "utf8");
  }

  useNext(): void {
    this.use(MODES[(MODES.indexOf(this.#current) + 1) % MODES.length]!);
  }

  allows(tool: string): boolean {
    if (ALWAYS_ASK.has(tool)) return false;
    return this.#current === "all" || (this.#current === "safe" && isSafe(tool));
  }
}

export function isSafe(tool: string): boolean {
  return SAFE_TOOLS.has(tool);
}

function savedIn(path: string): Mode {
  if (!existsSync(path)) return "ask";
  try {
    return JSON.parse(readFileSync(path, "utf8")).mode === "safe" ? "safe" : "ask";
  } catch {
    return "ask";
  }
}
