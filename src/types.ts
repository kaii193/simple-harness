export const Risk = {
  /** Changes nothing. */
  Read: 0,
  /** Affects only the actor and can be undone. */
  Personal: 1,
  /** Money, contracts, other people. */
  Sensitive: 2,
  /** Never run by an agent under the default policy. */
  Irreversible: 3,
} as const;
export type Risk = (typeof Risk)[keyof typeof Risk];

export type Status =
  | "running"
  | "waiting" // a person must approve something
  | "done" // the final answer was accepted by the verifier
  | "unverified" // the final answer kept failing the verifier
  | "budget"
  | "stuck" // the same call kept failing
  | "cut_short" // the model stopped before its answer was complete; can be resumed
  | "cancelled" // the caller aborted; can be resumed
  | "error"; // the model could not be reached; can be resumed

export type Args = Record<string, unknown>;

export interface ModelCall {
  name: string;
  arguments: Args;
  parseError?: string;
}

export interface ToolCall extends ModelCall {
  /** Given by the harness, unique within the session. */
  id: string;
}

export type CutReason = "length" | "filter";

export interface Image {
  mediaType: string;
  data: string;
}

export type UserInput = string | { text: string; images?: Image[] };

export type Message =
  | { role: "system"; content: string }
  | { role: "user"; content: string; images?: Image[] }
  | { role: "assistant"; content: string; reasoning?: string; toolCalls: ToolCall[]; cutShort?: CutReason }
  | { role: "tool"; toolCallId: string; name: string; content: string };

export interface TokenSplit {
  input: number;
  output: number;
  cached: number;
}

export interface Usage {
  steps: number;
  tokens: number;
  ms: number;
  split?: TokenSplit;
}

/** "unknown": the action may or may not have happened. */
export type Outcome = "done" | "failed" | "unknown";

export interface Receipt {
  callId: string;
  tool: string;
  outcome: Outcome;
  result: unknown;
}

/** Everything needed to continue a run in another process. Plain JSON; never holds secrets. */
export interface Session {
  id: string;
  actor: string;
  status: Status;
  messages: Message[];
  summary?: { text: string; until: number };
  hasSummaryFailed?: boolean;
  pending: ToolCall[];
  /** The call whose side effect may already have happened. */
  startedCall: string | null;
  receipts: Receipt[];
  usage: Usage;
  totalTokens: number;
  callCount: number;
  verifyRounds: number;
  failing: { key: string; count: number } | null;
  inboxRead?: number;
  asking?: { approval: PendingApproval; accept?: boolean };
  error: string | null;
  version: number;
}

export interface PendingApproval {
  id: string;
  tool: string;
  risk: Risk;
  summary: string;
  expiresAt: number;
}

export interface RunResult {
  sessionId: string;
  status: Status;
  text: string;
  /** What really happened, recorded by code. Trust this over `text`. */
  receipts: Receipt[];
  usage: Usage;
  totalTokens: number;
  approval: PendingApproval | null;
  error: string | null;
}
