import { existsSync, readFileSync, writeFileSync } from "node:fs";

export class SandboxChoice {
  readonly #path: string;
  #isOn: boolean;

  constructor(path: string) {
    this.#path = path;
    this.#isOn = savedIn(path) ?? true;
  }

  get isOn(): boolean {
    return this.#isOn;
  }

  make(isOn: boolean): void {
    this.#isOn = isOn;
    writeFileSync(this.#path, JSON.stringify({ isOn }), "utf8");
  }
}

function savedIn(path: string): boolean | null {
  if (!existsSync(path)) return null;
  try {
    const { isOn } = JSON.parse(readFileSync(path, "utf8"));
    return typeof isOn === "boolean" ? isOn : null;
  } catch {
    return null;
  }
}
