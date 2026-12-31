export type InboxKind = "result" | "note" | "guidance";

export interface NewInboxMessage {
  id: string;
  sessionId: string;
  from: string;
  kind: InboxKind;
  text: string;
}

export interface InboxMessage extends Omit<NewInboxMessage, "id" | "sessionId"> {
  position: number;
}

export interface Inbox {
  post(message: NewInboxMessage): Promise<void>;
  messagesAfter(sessionId: string, position: number): Promise<InboxMessage[]>;
}

export function inboxMessageFrom(row: Record<string, unknown>): InboxMessage {
  return { position: Number(row.position), from: String(row.sender), kind: String(row.kind) as InboxKind, text: String(row.body) };
}
