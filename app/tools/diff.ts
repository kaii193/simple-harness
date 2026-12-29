const MAX_COMPARISONS = 1_000_000;
const CONTEXT_ROWS = 2;

export interface DiffRow {
  mark: "+" | "-" | " ";
  line: number;
  text: string;
}

export function diffRows(before: string, after: string): DiffRow[] {
  const rows = compare(linesOf(before), linesOf(after));
  return rows.filter((_, at) => rows.slice(Math.max(0, at - CONTEXT_ROWS), at + CONTEXT_ROWS + 1).some(({ mark }) => mark !== " "));
}

function linesOf(text: string): string[] {
  const lines = text.split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

function compare(before: string[], after: string[]): DiffRow[] {
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) start += 1;
  let same = 0;
  while (same < before.length - start && same < after.length - start && before.at(-1 - same) === after.at(-1 - same)) same += 1;
  const kept = (text: string, line: number): DiffRow => ({ mark: " ", line: line + 1, text });
  return [
    ...after.slice(0, start).map(kept),
    ...compareMiddle(before.slice(start, before.length - same), after.slice(start, after.length - same), start),
    ...after.slice(after.length - same).map((text, index) => kept(text, after.length - same + index)),
  ];
}

function compareMiddle(before: string[], after: string[], offset: number): DiffRow[] {
  const shared = before.length * after.length > MAX_COMPARISONS ? null : sharedLengths(before, after);
  const rows: DiffRow[] = [];
  let oldAt = 0;
  let newAt = 0;
  while (oldAt < before.length || newAt < after.length) {
    const isSame = shared && oldAt < before.length && newAt < after.length && before[oldAt] === after[newAt];
    const canRemove = oldAt < before.length
      && (newAt >= after.length || !shared || shared[oldAt + 1]![newAt]! >= shared[oldAt]![newAt + 1]!);
    if (isSame) {
      rows.push({ mark: " ", line: offset + newAt + 1, text: after[newAt]! });
      oldAt += 1;
      newAt += 1;
    } else if (canRemove) {
      rows.push({ mark: "-", line: offset + oldAt + 1, text: before[oldAt]! });
      oldAt += 1;
    } else {
      rows.push({ mark: "+", line: offset + newAt + 1, text: after[newAt]! });
      newAt += 1;
    }
  }
  return rows;
}

function sharedLengths(before: string[], after: string[]): number[][] {
  const table = Array.from({ length: before.length + 1 }, () => new Array<number>(after.length + 1).fill(0));
  for (let oldAt = before.length - 1; oldAt >= 0; oldAt--) {
    for (let newAt = after.length - 1; newAt >= 0; newAt--) {
      table[oldAt]![newAt] = before[oldAt] === after[newAt] ? table[oldAt + 1]![newAt + 1]! + 1
        : Math.max(table[oldAt + 1]![newAt]!, table[oldAt]![newAt + 1]!);
    }
  }
  return table;
}
