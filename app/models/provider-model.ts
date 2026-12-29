import { ChatCompletionsModel, type Model } from "../../src/index.ts";
import type { Credential } from "../auth/credentials.ts";
import { OUT_OF_CREDIT_CODES } from "../credit/trouble.ts";

export function modelFor({ provider, baseUrl, apiKey, model }: Credential): Model {
  const extra = provider === "deepseek" ? { thinking: { type: "disabled" } } : {};
  return new ChatCompletionsModel({ baseUrl, apiKey, model, extra, noRetryCodes: OUT_OF_CREDIT_CODES });
}
