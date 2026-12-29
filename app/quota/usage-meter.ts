import { DatabaseSync } from "node:sqlite";

export class UsageMeter {
  readonly #db: DatabaseSync;
  readonly #limits: ReadonlyMap<string, number | null>;
  readonly #now: () => number;

  constructor(path: string, limits: ReadonlyMap<string, number | null>, now: () => number = Date.now) {
    this.#db = new DatabaseSync(path, { timeout: 10_000 });
    this.#limits = limits;
    this.#now = now;
    this.#db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS usage (
        day TEXT NOT NULL, name TEXT NOT NULL, tokens INTEGER NOT NULL, PRIMARY KEY (day, name));
    `);
  }

  add(name: string, tokens: number): void {
    this.#db.prepare(`
      INSERT INTO usage VALUES (?, ?, ?) ON CONFLICT (day, name) DO UPDATE SET tokens = tokens + excluded.tokens
    `).run(this.#today(), name, tokens);
  }

  usedToday(name: string): number {
    const row = this.#db.prepare("SELECT tokens FROM usage WHERE day = ? AND name = ?").get(this.#today(), name);
    return Number(row?.tokens ?? 0);
  }

  limitOf(name: string): number | null {
    return this.#limits.get(name) ?? null;
  }

  isSpent(name: string): boolean {
    const limit = this.limitOf(name);
    return limit !== null && this.usedToday(name) >= limit;
  }

  close(): void {
    this.#db.close();
  }

  #today(): string {
    const date = new Date(this.#now());
    const twoDigits = (part: number) => String(part).padStart(2, "0");
    return `${date.getFullYear()}-${twoDigits(date.getMonth() + 1)}-${twoDigits(date.getDate())}`;
  }
}
