const COLOR_CODE = /\u001b\[[0-9;]*m/g;
const NO_WIDTH = /[\p{M}\p{Cf}]/u;
const DOUBLE_WIDTH = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Emoji_Presentation}\u3000-\u303e\uff01-\uff60]/u;
const characters = new Intl.Segmenter(undefined, { granularity: "grapheme" });

export function charactersOf(text: string): string[] {
  return [...characters.segment(text)].map(({ segment }) => segment);
}

export function widthOf(text: string): number {
  return charactersOf(text.replaceAll(COLOR_CODE, "")).reduce((width, character) => width + characterWidth(character), 0);
}

export function fit(text: string, width: number): string {
  if (widthOf(text) <= width) return text;
  return `${rowsOf(text, Math.max(1, width - 1))[0]}…`;
}

export function rowsOf(text: string, width: number): string[] {
  const rows = [""];
  let used = 0;
  for (const character of charactersOf(text)) {
    const size = characterWidth(character);
    if (used + size > width && used > 0) {
      rows.push("");
      used = 0;
    }
    rows[rows.length - 1] += character;
    used += size;
  }
  return rows;
}

function characterWidth(character: string): number {
  const [first = ""] = character;
  if (NO_WIDTH.test(first)) return 0;
  return DOUBLE_WIDTH.test(character) ? 2 : 1;
}
