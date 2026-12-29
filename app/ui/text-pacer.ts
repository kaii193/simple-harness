const CALM_WORD_MS = 60;
const FASTEST_WORD_MS = 30;
const PACE_STEP_MS = 1;
const CATCH_UP_MS = 4_000;
const CHARS_PER_WORD = 5;
const NEXT_WORD = /^\s*(?:\S{12}|\S+(?=\s))/u;

export class TextPacer {
  readonly #show: (text: string) => void;
  #waiting = "";
  #wordMs = CALM_WORD_MS;
  #timer: NodeJS.Timeout | null = null;
  #isEnding = false;
  #isRushing = false;
  #finished: (() => void) | null = null;

  constructor(show: (text: string) => void) {
    this.#show = show;
  }

  push(text: string): void {
    this.#waiting += text;
    if (this.#isRushing) this.#showAll();
    else if (!this.#timer) this.#showNext();
  }

  finish(): Promise<void> {
    this.#isEnding = true;
    return new Promise((resolve) => {
      this.#finished = resolve;
      if (!this.#timer) this.#showNext();
    });
  }

  rush(): void {
    this.#isRushing = true;
    this.#showAll();
  }

  drop(): boolean {
    const hadText = this.#waiting.trim() !== "";
    this.#waiting = "";
    this.#showAll();
    return hadText;
  }

  #showAll(): void {
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
    const rest = this.#waiting;
    this.#waiting = "";
    if (rest) this.#show(rest);
    this.#settle();
  }

  #showNext(): void {
    this.#timer = null;
    const word = NEXT_WORD.exec(this.#waiting)?.[0] ?? (this.#isEnding ? this.#waiting : "");
    if (!word) {
      this.#settle();
      return;
    }
    this.#waiting = this.#waiting.slice(word.length);
    this.#show(word);
    if (this.#isEnding && !this.#waiting) this.#settle();
    else this.#timer = setTimeout(() => this.#showNext(), this.#nextPace());
  }

  #nextPace(): number {
    const waitingWords = Math.max(1, this.#waiting.length / CHARS_PER_WORD);
    const wanted = Math.min(CALM_WORD_MS, Math.max(FASTEST_WORD_MS, CATCH_UP_MS / waitingWords));
    const change = Math.max(-PACE_STEP_MS, Math.min(PACE_STEP_MS, wanted - this.#wordMs));
    this.#wordMs += change;
    return this.#wordMs;
  }

  #settle(): void {
    if (!this.#isEnding) return;
    this.#wordMs = CALM_WORD_MS;
    this.#isEnding = false;
    this.#isRushing = false;
    this.#finished?.();
    this.#finished = null;
  }
}
