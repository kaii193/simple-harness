import type { Paint } from "./theme.ts";
import { widthOf } from "./width.ts";

const DIVIDER_ROW = /^ *\|?(?: *:?-+:? *\|)* *:?-+:? *\|? *$/;
const CELL_BORDER = /(?<!\\)\|/;

export interface TableLook {
  paint: Paint;
  width: number;
  inline: (text: string) => string;
}

export function tableText(source: string, look: TableLook): string {
  const lines = source.replace(/\n$/, "").split("\n");
  const [head = "", divider = "", ...body] = lines;
  if (!divider.includes("|") || !DIVIDER_ROW.test(divider)) return lines.map(look.inline).join("\n");
  const names = cellsIn(head).map(look.inline);
  const rows = body.map((line) => names.map((_, column) => look.inline(cellsIn(line)[column] ?? "")));
  const widths = names.map((name, column) => Math.max(...[name, ...rows.map((row) => row[column]!)].map(widthOf)));
  const total = widths.reduce((sum, width) => sum + width, 3 * (widths.length - 1));
  return total > look.width ? asList(names, rows, look) : asGrid(names, rows, widths, look);
}

function cellsIn(line: string): string[] {
  return line.trim().replace(/^\|/, "").replace(/(?<!\\)\|$/, "").split(CELL_BORDER)
    .map((cell) => cell.trim().replaceAll("\\|", "|"));
}

function asGrid(names: string[], rows: string[][], widths: number[], { paint }: TableLook): string {
  const line = (cells: string[], style = (cell: string) => cell) => cells
    .map((cell, column) => style(cell) + (column === cells.length - 1 ? "" : " ".repeat(widths[column]! - widthOf(cell))))
    .join(paint.quiet(" │ "));
  const rule = paint.quiet(widths.map((width) => "─".repeat(width)).join("─┼─"));
  return [line(names, paint.strong), rule, ...rows.map((row) => line(row))].join("\n");
}

function asList(names: string[], rows: string[][], { paint }: TableLook): string {
  return rows.map((row) => row.map((cell, column) => names[column] ? `${paint.strong(`${names[column]}:`)} ${cell}` : cell).join("\n"))
    .join("\n\n");
}
