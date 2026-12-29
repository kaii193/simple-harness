import { type Model, ModelError, type ModelRequest, type Reply } from "../../src/index.ts";
import { diagnose, type Trouble } from "../credit/trouble.ts";
import { displayName } from "./display-name.ts";
import type { UsageMeter } from "../quota/usage-meter.ts";
import type { Text } from "../text/en.ts";

const BUSY_REST_MS = 60_000;

interface Slot {
  model: Model;
  blocked: { trouble: Trouble; until: number } | null;
}

export interface SlotStatus {
  name: string;
  state: string;
  isReady: boolean;
  usedToday: number;
  dailyLimit: number | null;
  isCurrent: boolean;
}

export type SwitchNotice = (from: string, to: string, reason: string) => void;

export class SwitchModel implements Model {
  readonly #slots: ReadonlyMap<string, Slot>;
  readonly #meter: UsageMeter;
  readonly #text: Text["keys"];
  readonly #onSwitch: SwitchNotice;
  readonly #now: () => number;
  #current: string;

  constructor(models: ReadonlyMap<string, Model>, meter: UsageMeter, text: Text["keys"], onSwitch: SwitchNotice, now: () => number = Date.now) {
    const [first] = models.keys();
    if (!first) throw new Error("at least one model is needed");
    this.#slots = new Map([...models].map(([name, model]) => [name, { model, blocked: null }]));
    this.#current = first;
    this.#meter = meter;
    this.#text = text;
    this.#onSwitch = onSwitch;
    this.#now = now;
  }

  get current(): string {
    return this.#current;
  }

  get names(): string[] {
    return [...this.#slots.keys()];
  }

  status(): SlotStatus[] {
    return this.names.map((name) => ({
      name, state: this.#describe(name), isReady: this.#isReady(name), usedToday: this.#meter.usedToday(name), dailyLimit: this.#meter.limitOf(name),
      isCurrent: name === this.#current,
    }));
  }

  use(wanted: string): boolean {
    const matches = this.names.filter((name) => name === wanted || providerOf(name) === wanted);
    const chosen = matches.find((name) => this.#isReady(name)) ?? matches[0];
    if (!chosen) return false;
    this.#slot(chosen).blocked = null;
    this.#current = chosen;
    return true;
  }

  async complete(request: ModelRequest): Promise<Reply> {
    const started = this.#current;
    const failures = new Map<string, string>();
    for (const name of this.#inOrderFrom(started)) {
      if (!this.#isReady(name)) {
        failures.set(name, this.#describe(name));
        continue;
      }
      if (name !== this.#current) this.#moveTo(name, failures.get(this.#current) ?? this.#text.troubles.failed);
      let hasShownText = false;
      const onText = request.onText && ((text: string) => {
        hasShownText = true;
        request.onText?.(text);
      });
      const slot = this.#slot(name);
      try {
        const reply = await slot.model.complete({ ...request, ...(onText && { onText }) });
        this.#meter.add(name, reply.tokens);
        return reply;
      } catch (error) {
        const canTryNext = error instanceof ModelError && !hasShownText && !request.signal.aborted;
        if (!canTryNext) throw error;
        failures.set(name, this.#block(slot, error));
      }
    }
    this.#current = started;
    throw new ModelError(this.#text.noneLeft([...failures].map(([name, reason]) => `${displayName(name, this.names)}: ${reason}`).join("; ")));
  }

  async askQuietly(request: ModelRequest): Promise<Reply | null> {
    const name = this.#current;
    if (!this.#isReady(name)) return null;
    const reply = await this.#slot(name).model.complete(request);
    this.#meter.add(name, reply.tokens);
    return reply;
  }

  #block(slot: Slot, error: ModelError): string {
    const trouble = diagnose(error);
    if (trouble === "failed") return `${this.#text.troubles.failed} (${error.message})`;
    slot.blocked = { trouble, until: trouble === "busy" ? this.#now() + BUSY_REST_MS : Infinity };
    return this.#text.troubles[trouble];
  }

  #describe(name: string): string {
    const { blocked } = this.#slot(name);
    if (!blocked || blocked.until <= this.#now()) return this.#meter.isSpent(name) ? this.#text.overQuota : this.#text.ready;
    if (blocked.until === Infinity) return this.#text.troubles[blocked.trouble];
    return this.#text.resting(this.#text.troubles[blocked.trouble], Math.ceil((blocked.until - this.#now()) / 1000));
  }

  #isReady(name: string): boolean {
    const { blocked } = this.#slot(name);
    const isBlocked = blocked !== null && blocked.until > this.#now();
    return !isBlocked && !this.#meter.isSpent(name);
  }

  #inOrderFrom(first: string): string[] {
    const at = this.names.indexOf(first);
    return [...this.names.slice(at), ...this.names.slice(0, at)];
  }

  #slot(name: string): Slot {
    const slot = this.#slots.get(name);
    if (!slot) throw new Error(`no model named ${name}`);
    return slot;
  }

  #moveTo(name: string, reason: string): void {
    const from = this.#current;
    this.#current = name;
    this.#onSwitch(from, name, reason);
  }
}

function providerOf(name: string): string {
  return name.split("#")[0]!;
}
