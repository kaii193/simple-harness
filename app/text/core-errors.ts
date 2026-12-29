type ToolLabels = Readonly<Record<string, string>>;

const ERROR_NAME = /^\w*Error: /;
const REPEATED_FAILURE = /^(\w+) failed (\d+) times in a row: .*/s;

const TRANSLATIONS: [pattern: RegExp, replacement: string | ((...parts: string[]) => string)][] = [
  [/reached the limit of (\d+) model calls/, "đã gọi AI đủ $1 lần"],
  [/reached the limit of (\d+) tokens/, "đã dùng quá $1 token"],
  [/reached the limit of (\d+) ms/, (_all, ms = "0") => `đã chạy quá ${Math.round(Number(ms) / 60_000)} phút`],
  [/the model endpoint failed (\d+) times: /g, "đã thử $1 lần, "],
  [/the model endpoint refused the request: /g, "yêu cầu bị từ chối, "],
  [/no connection/g, "không kết nối được"],
  [/the model stream was cut off/g, "câu trả lời bị đứt giữa chừng"],
  [/the model endpoint sent (?:a reply that could not be read|no stream)/g, "câu trả lời không đọc được"],
  [/no answer after (\d+) ms/g, (_all, ms = "0") => `không trả lời sau ${Math.round(Number(ms) / 1000)} giây`],
  [/the model reached its length limit/, "AI đã viết tới giới hạn độ dài"],
  [/the provider's content filter stopped the model/, "bộ lọc nội dung của nhà cung cấp đã chặn"],
  [/the model stopped early: ([\w.-]+)/g, "AI dừng giữa chừng, mã $1"],
  [/, code ([\w.-]+)/g, ", mã $1"],
];

export function inEnglish(error: string, labels: ToolLabels): string {
  return error.replace(ERROR_NAME, "")
    .replace(REPEATED_FAILURE, (_all, tool: string, count: string) => `"${labels[tool] ?? tool}" failed ${count} times in a row`);
}

export function inVietnamese(error: string, labels: ToolLabels): string {
  const start = error.replace(ERROR_NAME, "")
    .replace(REPEATED_FAILURE, (_all, tool: string, count: string) => `"${labels[tool] ?? tool}" lỗi ${count} lần liên tiếp`);
  return TRANSLATIONS.reduce(
    (text, [pattern, replacement]) => typeof replacement === "string" ? text.replace(pattern, replacement) : text.replace(pattern, replacement),
    start);
}
