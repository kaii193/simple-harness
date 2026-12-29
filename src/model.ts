import { setTimeout as sleep } from "node:timers/promises";
import type { ToolSpec } from "./tools.ts";
import type { Args, Message, ModelCall } from "./types.ts";

export class ModelError extends Error {
  readonly status: number | undefined;
  readonly code: string | undefined;

  constructor(message: string, { status, code, ...options }: ErrorOptions & { status?: number; code?: string | undefined } = {}) {
    super(message, options);
    this.status = status;
    this.code = code;
  }
}

export interface ModelRequest {
  messages: Message[];
  tools: ToolSpec[];
  signal: AbortSignal;
  /** When given, text is passed on as it arrives. */
  onText?: (text: string) => void;
}

export interface Reply {
  text: string;
  toolCalls: ModelCall[];
  tokens: number;
}

export interface Model {
  complete(request: ModelRequest): Promise<Reply>;
}

export interface ChatCompletionsOptions {
  baseUrl: string;
  apiKey: string;
  model: string;
  retries?: number;
  backoffMs?: number;
  noRetryCodes?: ReadonlySet<string>;
  /** Extra body fields, such as temperature. */
  extra?: Record<string, unknown>;
}

const RETRY = new Set([408, 429, 500, 502, 503, 504]);
const SAFE_CODE = /^[\w.-]{1,64}$/;

interface WireCall {
  index?: number;
  id?: string;
  function?: { name?: string; arguments?: string };
}

/** Any endpoint that speaks the OpenAI chat completions format. */
export class ChatCompletionsModel implements Model {
  readonly #options: ChatCompletionsOptions;

  constructor(options: ChatCompletionsOptions) {
    this.#options = options;
  }

  static fromEnv(env: NodeJS.ProcessEnv = process.env): ChatCompletionsModel {
    const { LLM_BASE_URL: baseUrl, LLM_API_KEY: apiKey, LLM_MODEL: model } = env;
    if (!baseUrl || !apiKey || !model) throw new Error("set LLM_BASE_URL, LLM_API_KEY and LLM_MODEL");
    return new ChatCompletionsModel({ baseUrl, apiKey, model });
  }

  async complete({ messages, tools, signal, onText }: ModelRequest): Promise<Reply> {
    const { model, extra } = this.#options;
    const response = await this.#post({
      model,
      messages: messages.map(toWire),
      ...(tools.length && { tools: tools.map((tool) => ({ type: "function", function: tool })) }),
      ...(onText && { stream: true, stream_options: { include_usage: true } }),
      ...extra,
    }, signal);
    try {
      return onText ? await readStream(response, onText) : readWhole(await response.json());
    } catch (error) {
      if (error instanceof ModelError || signal.aborted) throw error;
      throw new ModelError("the model endpoint sent a reply that could not be read", { cause: error });
    }
  }

  async #post(body: unknown, signal: AbortSignal): Promise<Response> {
    const { baseUrl, apiKey, retries = 2, backoffMs = 1000, noRetryCodes } = this.#options;
    for (let attempt = 0; ; attempt++) {
      let problem: string;
      let details: { status?: number; code?: string | undefined } = {};
      try {
        const response = await fetch(`${baseUrl.replace(/\/+$/, "")}/chat/completions`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
          body: JSON.stringify(body),
          signal,
        });
        if (response.ok) return response;
        const code = await errorCode(response);
        details = { status: response.status, code };
        problem = code ? `HTTP ${response.status}, code ${code}` : `HTTP ${response.status}`;
        const canRetry = RETRY.has(response.status) && !(code && noRetryCodes?.has(code));
        if (!canRetry) throw new ModelError(`the model endpoint refused the request: ${problem}`, details);
      } catch (error) {
        if (error instanceof ModelError || signal.aborted) throw error;
        problem = "no connection";
      }
      if (attempt >= retries) throw new ModelError(`the model endpoint failed ${attempt + 1} times: ${problem}`, details);
      await sleep(backoffMs * 2 ** attempt, undefined, { signal });
    }
  }
}

async function errorCode(response: Response): Promise<string | undefined> {
  const text = await response.text();
  try {
    const code: unknown = JSON.parse(text).error.code;
    const isUsable = (typeof code === "string" || typeof code === "number") && SAFE_CODE.test(String(code));
    return isUsable ? String(code) : undefined;
  } catch {
    return undefined;
  }
}

function toWire(message: Message): unknown {
  if (message.role === "tool") {
    return { role: "tool", tool_call_id: message.toolCallId, content: message.content };
  }
  if (message.role === "assistant" && message.toolCalls.length) {
    return {
      role: "assistant",
      content: message.content || null,
      tool_calls: message.toolCalls.map((call) => ({
        id: call.id, type: "function", function: { name: call.name, arguments: JSON.stringify(call.arguments) },
      })),
    };
  }
  return { role: message.role, content: message.content };
}

function fromWire(call: WireCall): ModelCall {
  const name = call.function?.name ?? "";
  try {
    const parsed: unknown = JSON.parse(call.function?.arguments || "{}");
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return { name, arguments: parsed as Args };
    }
    return { name, arguments: {}, parseError: "arguments must be a JSON object" };
  } catch {
    return { name, arguments: {}, parseError: "arguments are not valid JSON" };
  }
}

function readWhole(body: any): Reply {
  const message = body.choices[0].message;
  return {
    text: message.content ?? "",
    toolCalls: (message.tool_calls ?? []).map(fromWire),
    tokens: body.usage?.total_tokens ?? 0,
  };
}

async function readStream(response: Response, onText: (text: string) => void): Promise<Reply> {
  if (!response.body) throw new ModelError("the model endpoint sent no stream");
  const calls: WireCall[] = [];
  let text = "", tokens = 0, finished = false, rest = "";

  const take = (line: string) => {
    if (!line.startsWith("data:")) return;
    const data = line.slice(5).trim();
    if (data === "[DONE]") {
      finished = true;
      return;
    }
    const chunk = JSON.parse(data);
    tokens = chunk.usage?.total_tokens ?? tokens;
    const choice = chunk.choices?.[0];
    if (choice?.finish_reason) finished = true;
    if (choice?.delta?.content) {
      text += choice.delta.content;
      onText(choice.delta.content);
    }
    for (const part of (choice?.delta?.tool_calls ?? []) as WireCall[]) {
      const call = (calls[part.index ?? 0] ??= { function: { name: "", arguments: "" } }).function!;
      call.name += part.function?.name ?? "";
      call.arguments += part.function?.arguments ?? "";
    }
  };

  const decoder = new TextDecoder();
  for await (const bytes of response.body) {
    const lines = (rest + decoder.decode(bytes, { stream: true })).split("\n");
    rest = lines.pop() ?? "";
    lines.forEach(take);
  }
  take(rest);
  if (!finished) throw new ModelError("the model stream was cut off");
  return { text, toolCalls: calls.filter(Boolean).map(fromWire), tokens };
}

type Step = string | [name: string, args: Args][] | ((request: ModelRequest) => Reply | Promise<Reply>);

/** Plays fixed replies, for tests and demos. Text ends the turn; a list calls tools. */
export class ScriptedModel implements Model {
  readonly requests: ModelRequest[] = [];
  readonly #steps: Step[];

  constructor(steps: Step[]) {
    this.#steps = [...steps];
  }

  async complete(request: ModelRequest): Promise<Reply> {
    this.requests.push(request);
    const step = this.#steps.shift();
    if (step === undefined) throw new ModelError("the script has no more steps");
    if (typeof step === "function") return step(request);
    if (typeof step === "string") {
      request.onText?.(step);
      return { text: step, toolCalls: [], tokens: 10 };
    }
    return { text: "", toolCalls: step.map(([name, args]) => ({ name, arguments: args })), tokens: 10 };
  }
}
