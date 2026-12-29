import type { Text } from "../text/en.ts";

const PROVIDERS = ["deepseek", "glm"] as const;
export type Provider = (typeof PROVIDERS)[number];

export interface Credential {
  name: string;
  provider: Provider;
  baseUrl: string;
  model: string;
  apiKey: string;
  dailyTokens: number | null;
}

export function credentialsFrom(env: NodeJS.ProcessEnv, first: string, text: Text["settings"]): Credential[] {
  if (!isProvider(first)) throw new Error(text.unknownProvider(first, PROVIDERS.join(", ")));
  const ordered = [first, ...PROVIDERS.filter((provider) => provider !== first)];
  const credentials = ordered.flatMap((provider) => credentialsOf(env, provider, text));
  if (!credentials.length) throw new Error(text.noKey);
  return credentials;
}

export function webSearchKeyFrom(env: NodeJS.ProcessEnv): string | null {
  return env.TAVILY_API_KEY?.trim() || null;
}

function credentialsOf(env: NodeJS.ProcessEnv, provider: Provider, text: Text["settings"]): Credential[] {
  const prefix = provider.toUpperCase();
  const keys = apiKeysFrom(env, prefix);
  if (!keys.length) return [];
  const shared = {
    provider,
    baseUrl: required(env, `${prefix}_BASE_URL`, text),
    model: required(env, `${prefix}_MODEL`, text),
    dailyTokens: optionalLimit(env, `${prefix}_DAILY_TOKENS`, text),
  };
  return keys.map(({ number, apiKey }) => ({ ...shared, name: `${provider}#${number}`, apiKey }));
}

function apiKeysFrom(env: NodeJS.ProcessEnv, prefix: string): { number: number; apiKey: string }[] {
  const pattern = new RegExp(`^${prefix}_API_KEY(?:_([2-9]|[1-9]\\d+))?$`);
  return Object.entries(env)
    .flatMap(([name, value]) => {
      const match = pattern.exec(name);
      const apiKey = value?.trim();
      return match && apiKey ? [{ number: Number(match[1] ?? 1), apiKey }] : [];
    })
    .sort((a, b) => a.number - b.number);
}

function required(env: NodeJS.ProcessEnv, name: string, text: Text["settings"]): string {
  const value = env[name]?.trim();
  if (!value) throw new Error(text.missing(name));
  return value;
}

function optionalLimit(env: NodeJS.ProcessEnv, name: string, text: Text["settings"]): number | null {
  const value = env[name]?.trim();
  if (!value) return null;
  if (!/^[1-9]\d*$/.test(value)) throw new Error(text.notWholeNumber(name));
  return Number(value);
}

function isProvider(name: string): name is Provider {
  return PROVIDERS.some((provider) => provider === name);
}
