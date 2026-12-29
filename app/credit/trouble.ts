import type { ModelError } from "../../src/index.ts";

const NOT_COVERED_CODES = new Set(["1311", "1315"]);

export const OUT_OF_CREDIT_CODES: ReadonlySet<string> = new Set([
  "1113", "1308", "1309", "1310", "1314", "1316", "1317", "1318", "1319", "1320", "1321",
]);

export type Trouble = "out-of-credit" | "rejected" | "busy" | "failed";

export function diagnose({ status, code = "" }: ModelError): Trouble {
  if (status === 402 || OUT_OF_CREDIT_CODES.has(code)) return "out-of-credit";
  if (status === 401 || status === 403 || NOT_COVERED_CODES.has(code)) return "rejected";
  if (status === 429) return "busy";
  return "failed";
}
