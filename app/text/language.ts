import { en, type Text } from "./en.ts";
import { vi } from "./vi.ts";

const LANGUAGES: Record<string, Text> = { en, vi };

export function textFrom(env: NodeJS.ProcessEnv): Text {
  const wanted = env.APP_LANGUAGE?.trim().toLowerCase() || "en";
  const text = Object.hasOwn(LANGUAGES, wanted) ? LANGUAGES[wanted] : undefined;
  if (!text) throw new Error(`APP_LANGUAGE must be one of: ${Object.keys(LANGUAGES).join(", ")}`);
  return text;
}
