import { ChatCompletionsModel, type Model } from "../../src/index.ts";
import type { Credential } from "../auth/credentials.ts";
import { OUT_OF_CREDIT_CODES } from "../credit/trouble.ts";

const SILENCE_MS = 30_000;

export function modelFor({ provider, baseUrl, apiKey, model }: Credential, { isThinking = false } = {}): Model {
  const extra = provider === "deepseek" ? { thinking: { type: isThinking ? "enabled" : "disabled" } } : {};
  return new ChatCompletionsModel({ baseUrl, apiKey, model, extra, noRetryCodes: OUT_OF_CREDIT_CODES, silenceMs: SILENCE_MS });
}
