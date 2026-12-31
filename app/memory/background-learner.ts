import type { Sink } from "../../src/index.ts";
import type { Text } from "../text/en.ts";
import type { Learner } from "./learner.ts";

const IDLE_MS = 30_000;

export interface BackgroundLearnerOptions {
  learner: Learner;
  log: Sink;
  text: Text;
  actor: string;
  isOn: boolean;
}

export class BackgroundLearner {
  readonly #options: BackgroundLearnerOptions;
  readonly #lessons: string[] = [];
  #timer: NodeJS.Timeout | undefined;

  constructor(options: BackgroundLearnerOptions) {
    this.#options = options;
  }

  learnNow(): void {
    this.#learnAfter(0);
  }

  learnWhenIdle(): void {
    this.#learnAfter(IDLE_MS);
  }

  takeLessons(): string[] {
    return this.#lessons.splice(0);
  }

  #learnAfter(delayMs: number): void {
    clearTimeout(this.#timer);
    if (this.#options.isOn) this.#timer = setTimeout(() => void this.#learn(), delayMs);
  }

  async #learn(): Promise<void> {
    const { learner, log, text: { commands }, actor } = this.#options;
    try {
      const { added, removed } = await learner.learn();
      this.#lessons.push(...removed.map(commands.unlearned), ...added.map(commands.learned));
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      await log({ at: new Date().toISOString(), kind: "learning_failed", sessionId: "", actor, data: { reason } });
    }
  }
}
