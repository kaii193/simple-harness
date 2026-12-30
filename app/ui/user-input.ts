export type Approval = "yes" | "always" | "no";
export type CommandRow = readonly [name: string, meaning: string];

export interface AskOptions {
  footer: () => string;
  commands: readonly CommandRow[];
  onToggleAuto: () => void;
}

export interface RunKeys {
  onInterrupt: () => void;
  onHurry: () => void;
}

export interface UserInput {
  ask(options: AskOptions): Promise<string | null>;
  approve(always: string | null): Promise<Approval>;
  pick(rows: readonly string[], start?: number): Promise<number | null>;
  watchRun(keys: RunKeys): () => void;
  close(): void;
}
