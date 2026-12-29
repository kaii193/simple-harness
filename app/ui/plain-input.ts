import { createInterface, type Interface } from "node:readline/promises";
import type { Text } from "../text/en.ts";
import type { Approval, AskOptions, UserInput } from "./user-input.ts";

const YES = new Set(["y", "yes"]);

export class PlainInput implements UserInput {
  readonly #terminal: Interface;
  readonly #text: Text;

  constructor(input: NodeJS.ReadableStream, output: NodeJS.WritableStream, text: Text) {
    this.#text = text;
    this.#terminal = createInterface({ input, output });
    this.#terminal.on("close", () => process.exit());
  }

  async ask({ footer }: AskOptions): Promise<string | null> {
    const typed = await this.#terminal.question(`\n${footer()}\n> `);
    return typed.trim() === "exit" ? null : typed;
  }

  async approve(): Promise<Approval> {
    const reply = await this.#terminal.question(`  ${this.#text.run.approvalKeys("y", "n")} > `);
    return YES.has(reply.trim().toLowerCase()) ? "yes" : "no";
  }

  async pick(rows: readonly string[]): Promise<number | null> {
    const list = rows.map((row, index) => `  ${index + 1}. ${row}`).join("\n");
    const chosen = Number(await this.#terminal.question(`${list}\n  ${this.#text.commands.pickNumber} > `));
    return Number.isInteger(chosen) && chosen >= 1 && chosen <= rows.length ? chosen - 1 : null;
  }

  watchRun(): () => void {
    return () => {};
  }

  close(): void {
    this.#terminal.close();
  }
}
