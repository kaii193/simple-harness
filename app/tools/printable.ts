const CONTROL_CHARACTERS = /[^\P{C}\n\t]/gu;

export function printable(text: string): string {
  return text.replaceAll("\r\n", "\n").replaceAll(CONTROL_CHARACTERS, "?");
}

export function printableLine(text: string): string {
  return printable(text).replaceAll(/\s/g, " ");
}

export function withoutControlCodes(text: string): string {
  return text.replaceAll(/[\0-\x08\x0b-\x1f\x7f-\x9f]/g, "");
}
