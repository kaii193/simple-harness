import type { Credential } from "../auth/credentials.ts";
import type { Text } from "../text/en.ts";

const TIMEOUT_MS = 10_000;

export async function describeBalance({ provider, baseUrl, apiKey }: Credential, text: Text["balance"]): Promise<string> {
  if (provider !== "deepseek") return text.notOffered;
  try {
    const response = await fetch(new URL("/user/balance", baseUrl), {
      headers: { authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) return text.refused(response.status);
    return balanceText(await response.json(), text) ?? text.unreadable;
  } catch {
    return text.unreachable;
  }
}

function balanceText(body: unknown, text: Text["balance"]): string | null {
  if (!isRecord(body) || !Array.isArray(body.balance_infos)) return null;
  const amounts = body.balance_infos.filter(isRecord).map((info) => `${info.total_balance} ${info.currency}`);
  if (!amounts.length) return null;
  return body.is_available === false ? text.notEnough(amounts.join(", ")) : amounts.join(", ");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}
