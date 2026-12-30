import { type Credential, credentialsFrom, type Provider, webSearchKeyFrom } from "./auth/credentials.ts";
import { en, type Text } from "./text/en.ts";
import { textFrom } from "./text/language.ts";

const DEFAULT_PROVIDER: Provider = "deepseek";

export interface Settings {
  text: Text;
  credentials: Credential[];
  webSearchKey: string | null;
  isThinking: boolean;
  isLearningOn: boolean;
}

export function settingsFrom(env: NodeJS.ProcessEnv, firstProvider: string = DEFAULT_PROVIDER): Settings {
  const text = explained(() => textFrom(env), en);
  return {
    text,
    credentials: explained(() => credentialsFrom(env, firstProvider, text.settings), text),
    webSearchKey: webSearchKeyFrom(env),
    isThinking: switchIn(env.DEEPSEEK_THINKING) === "on",
    isLearningOn: switchIn(env.AUTO_MEMORY) !== "off",
  };
}

function explained<T>(load: () => T, { start }: Text): T {
  try {
    return load();
  } catch (error) {
    throw new Error(start.failed(error instanceof Error ? error.message : String(error)), { cause: error });
  }
}

function switchIn(value: string | undefined): string | undefined {
  return value?.trim().toLowerCase();
}
