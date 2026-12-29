import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

export interface HarnessEvent {
  at: string;
  kind: string;
  sessionId: string;
  actor: string;
  data: Record<string, unknown>;
}

/** If a sink throws, the run stops. The loop logs before it acts, so nothing is ever run unlogged. */
export type Sink = (event: HarnessEvent) => void | Promise<void>;

const SECRET = /token$|password|passwd|secret|api_?key|authorization|cookie/i;

/** Hides values by field name. It cannot spot a secret written inside free text. */
export function redact(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redact);
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, SECRET.test(key) ? "[hidden]" : redact(item)]));
  }
  return value;
}

export function jsonlSink(path: string): Sink {
  mkdirSync(dirname(path), { recursive: true });
  return (event) => appendFileSync(path, `${JSON.stringify(event)}\n`);
}
