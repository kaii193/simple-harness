import type { Credential } from "./auth/credentials.ts";
import { describeBalance } from "./credit/balance.ts";
import type { MemoryFile } from "./memory/memory-file.ts";
import { displayName } from "./models/display-name.ts";
import type { SlotStatus, SwitchModel } from "./models/switch-model.ts";
import type { Text } from "./text/en.ts";
import type { UndoLog } from "./workspace/undo-log.ts";
import { printable, printableLine } from "./tools/printable.ts";
import { paint } from "./ui/theme.ts";
import type { CommandRow } from "./ui/user-input.ts";

const BAR_WIDTH = 20;

export interface CommandContext {
  model: SwitchModel;
  credentials: readonly Credential[];
  memories: readonly MemoryFile[];
  undo: UndoLog;
  hasWebSearch: boolean;
  text: Text;
  confirmation: { isAuto: boolean };
}

export function commandRows({ commands }: Text): CommandRow[] {
  return [
    ["/model", commands.model], ["/workspace", commands.workspace], ["/sandbox", commands.sandbox], ["/memory", commands.memory],
    ["/undo", commands.undo], ["/resume", commands.resume], ["/clear", commands.clear], ["/auto", commands.auto],
    ["/status", commands.status], ["/credit", commands.credit], ["/help", commands.help], ["/exit", commands.exit],
  ];
}

export async function runCommand(command: string, context: CommandContext): Promise<string> {
  const { model, credentials, text, confirmation } = context;
  if (command === "/help") return helpText(text);
  if (command === "/status") return statusText(context);
  if (command === "/credit") return (await Promise.all(credentials.map((credential) => creditLine(credential, model.names, text)))).join("\n");
  if (command === "/memory") return memoryText(context);
  if (command === "/undo") return undoText(context);
  if (command === "/auto") {
    confirmation.isAuto = !confirmation.isAuto;
    return confirmation.isAuto ? paint.warning(`  ! ${text.commands.autoOn}`) : `  ${paint.good("√")} ${text.commands.autoOff}`;
  }
  return `${paint.bad(`  × ${text.commands.unknown(command)}`)}\n${helpText(text)}`;
}

function undoText({ undo, text: { commands } }: CommandContext): string {
  const undone = undo.undo();
  if (!undone) return `  ${commands.nothingToUndo}`;
  const path = printableLine(undone.path);
  if (undone.outcome === "changed-since") return paint.warning(`  ! ${commands.changedSince(path, undone.copy)}`);
  return `  ${paint.good("√")} ${undone.outcome === "restored" ? commands.restored(path) : commands.removed(path)}`;
}

function memoryText({ memories, text: { commands } }: CommandContext): string {
  const sections = memories.filter((memory) => memory.text().trim()).map((memory) => memorySection(memory, commands));
  return sections.join("\n\n") || `  ${commands.memoryEmpty}`;
}

function memorySection(memory: MemoryFile, commands: Text["commands"]): string {
  const rows = printable(memory.text().trim()).split("\n").map((row) => `  ${row}`);
  return [...rows, paint.quiet(`  ${commands.memoryPlace(memory.path)}`)].join("\n");
}

function helpText(text: Text): string {
  return [...commandRows(text), ...text.commands.shortcuts].map(([name, meaning]) => `  ${paint.accent(name.padEnd(14))} ${meaning}`).join("\n");
}

function statusText({ model, text, hasWebSearch }: CommandContext): string {
  const web = hasWebSearch ? text.commands.webOn : text.commands.webOff;
  return [...model.status().map((status) => statusLine(status, model.names, text)), `    ${web}`].join("\n");
}

function statusLine({ name, state, isReady, usedToday, dailyLimit, isCurrent }: SlotStatus, names: readonly string[], { locale, commands }: Text): string {
  const mark = isCurrent ? paint.accent("►") : " ";
  const shownState = isReady ? paint.good(state) : paint.bad(state);
  const used = usedToday.toLocaleString(locale);
  const usage = dailyLimit === null ? commands.unlimited(used)
    : `${usageBar(usedToday / dailyLimit)} ${commands.limited(used, dailyLimit.toLocaleString(locale))}`;
  return `  ${mark} ${paint.strong(displayName(name, names).padEnd(12))} ${shownState}\n    ${usage}`;
}

function usageBar(share: number): string {
  const filled = Math.min(BAR_WIDTH, Math.round(share * BAR_WIDTH));
  const color = share >= 1 ? paint.bad : share >= 0.8 ? paint.warning : paint.good;
  return `${color("█".repeat(filled))}${paint.quiet("░".repeat(BAR_WIDTH - filled))}`;
}

async function creditLine(credential: Credential, names: readonly string[], { balance }: Text): Promise<string> {
  return `    ${paint.strong(displayName(credential.name, names).padEnd(12))} ${await describeBalance(credential, balance)}`;
}
