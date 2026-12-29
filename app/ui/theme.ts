import { styleText } from "node:util";

export const paint = {
  strong: (text: string) => styleText("bold", text),
  slanted: (text: string) => styleText("italic", text),
  quiet: (text: string) => styleText("gray", text),
  accent: (text: string) => styleText("cyan", text),
  title: (text: string) => styleText(["bold", "cyan"], text),
  good: (text: string) => styleText("green", text),
  warning: (text: string) => styleText("yellow", text),
  bad: (text: string) => styleText("red", text),
};

export type Paint = typeof paint;
