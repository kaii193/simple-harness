import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const MAX_KEPT_CHANGES = 50;

interface Change {
  id: string;
  path: string;
  hadFile: boolean;
  afterHash: string;
}

export type Undone = { outcome: "restored" | "removed"; path: string } | { outcome: "changed-since"; path: string; copy: string | null };

export class UndoLog {
  readonly #folder: string;

  constructor(folder: string) {
    this.#folder = folder;
  }

  keep(path: string, after: string): void {
    mkdirSync(this.#folder, { recursive: true });
    const before = contentOf(path);
    const change: Change = { id: randomUUID(), path, hadFile: before !== null, afterHash: hashOf(Buffer.from(after)) };
    if (before) writeFileSync(this.#copyOf(change), before);
    const changes = [...this.#changes(), change];
    changes.slice(0, -MAX_KEPT_CHANGES).forEach((old) => rmSync(this.#copyOf(old), { force: true }));
    this.#save(changes.slice(-MAX_KEPT_CHANGES));
  }

  undo(): Undone | null {
    for (let last = this.#changes().at(-1); last; last = this.#changes().at(-1)) {
      const { path, hadFile, afterHash } = last;
      const before = hadFile ? readFileSync(this.#copyOf(last)) : null;
      const now = contentOf(path);
      const isAlreadyBack = before && now ? before.equals(now) : before === now;
      if (isAlreadyBack) {
        this.#dropLast();
        continue;
      }
      if (!now || hashOf(now) !== afterHash) {
        return { outcome: "changed-since", path, copy: hadFile ? this.#copyOf(last) : null };
      }
      if (before) writeFileSync(path, before);
      else rmSync(path);
      this.#dropLast();
      return { outcome: before ? "restored" : "removed", path };
    }
    return null;
  }

  #dropLast(): void {
    const changes = this.#changes();
    const last = changes.pop();
    this.#save(changes);
    if (last) rmSync(this.#copyOf(last), { force: true });
  }

  #changes(): Change[] {
    const text = contentOf(this.#indexPath);
    return text ? JSON.parse(text.toString("utf8")) : [];
  }

  #save(changes: Change[]): void {
    writeFileSync(this.#indexPath, JSON.stringify(changes), "utf8");
  }

  get #indexPath(): string {
    return join(this.#folder, "changes.json");
  }

  #copyOf({ id }: Change): string {
    return join(this.#folder, `${id}.before`);
  }
}

export function saveWithUndo(undo: UndoLog, path: string, content: string): void {
  undo.keep(path, content);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content, "utf8");
}

function contentOf(path: string): Buffer | null {
  try {
    return readFileSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

function hashOf(content: Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}
