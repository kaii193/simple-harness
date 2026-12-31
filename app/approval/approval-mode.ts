import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { Risk, riskPolicy } from "../../src/index.ts";

export const MODES = ["ask", "safe", "all"] as const;
export type Mode = (typeof MODES)[number];

export const askAboutRisks = riskPolicy({ ask: Risk.Irreversible });

const APPROVED_UP_TO: Readonly<Record<Mode, Risk>> = { ask: Risk.Read, safe: Risk.Personal, all: Risk.Sensitive };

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

  allows(risk: Risk): boolean {
    return risk <= APPROVED_UP_TO[this.#current];
  }
}

function savedIn(path: string): Mode {
  if (!existsSync(path)) return "ask";
  try {
    return JSON.parse(readFileSync(path, "utf8")).mode === "safe" ? "safe" : "ask";
  } catch {
    return "ask";
  }
}
