import { mkdirSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, sep } from "node:path";

const AROUND_QUOTES = /^(["'])(.*)\1$/;

export type WorkspaceProblem = "missing" | "app-folder";

export class Workspace {
  readonly #home: string;
  readonly #appFolder: string;
  readonly #used: Set<string>;
  #root: string;

  constructor(folder: string, appFolder: string) {
    mkdirSync(folder, { recursive: true });
    this.#home = realpathSync.native(folder);
    this.#appFolder = realpathSync.native(appFolder);
    this.#root = this.#home;
    this.#used = new Set([this.#home]);
  }

  get root(): string {
    return this.#root;
  }

  get used(): string[] {
    return [...this.#used];
  }

  use(typed: string): WorkspaceProblem | null {
    const wanted = typed.trim().replace(AROUND_QUOTES, "$2");
    if (!statSync(wanted, { throwIfNoEntry: false })?.isDirectory()) return "missing";
    const folder = realpathSync.native(wanted);
    const touchesApp = isInside(folder, this.#appFolder) || isInside(this.#appFolder, folder);
    if (touchesApp && !isInside(folder, this.#home)) return "app-folder";
    this.#root = folder;
    this.#used.add(folder);
    return null;
  }
}

function isInside(target: string, folder: string): boolean {
  const path = relative(folder, target);
  return !isAbsolute(path) && path.split(sep)[0] !== "..";
}
