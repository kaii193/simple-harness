import { defineTool, object, Risk, type Tool, type ToolContext, ToolError } from "../../src/index.ts";
import type { Text } from "../text/en.ts";
import { printableLine } from "./printable.ts";

const TAVILY_URL = "https://api.tavily.com";
const MAX_RESULTS = 5;
const MAX_PAGE_CHARS = 40_000;

const FAILURES: Record<number, string> = {
  401: "the web search key was rejected; the user must check TAVILY_API_KEY in .env",
  429: "too many web requests; wait before trying again",
  432: "the web search credit is used up",
  433: "the web search credit is used up",
};

export function webTools(apiKey: string, { approvals: text }: Text, baseUrl = TAVILY_URL): Tool[] {
  const post = (path: string, body: unknown, { signal }: ToolContext) => postJson(`${baseUrl}${path}`, apiKey, body, signal);

  return [
    defineTool({
      name: "web_search",
      description: "Search the web. Never put private content from the user's files in the query.",
      parameters: object({ query: { type: "string", minLength: 1, maxLength: 300 } }, ["query"]),
      risk: Risk.Sensitive,
      idempotent: true,
      summary: ({ query }) => text.search(printableLine(query)),
      async run({ query }, context) {
        const { results } = await post("/search", { query, max_results: MAX_RESULTS }, context);
        return recordsIn(results).map(({ title, url, content }) => ({ title, url, content }));
      },
    }),
    defineTool({
      name: "read_page",
      description: "Read the text of one web page. Never put private content from the user's files in the address.",
      parameters: object({ url: { type: "string", minLength: 1, maxLength: 2_000 } }, ["url"]),
      risk: Risk.Sensitive,
      idempotent: true,
      summary: ({ url }) => text.openPage(printableLine(url)),
      async run({ url }, context) {
        if (!isWebAddress(url)) throw new ToolError("only http and https addresses can be opened");
        const { results } = await post("/extract", { urls: [url], format: "markdown" }, context);
        const content = recordsIn(results)[0]?.raw_content;
        if (typeof content !== "string") throw new ToolError("this page could not be read");
        return { url, text: content.slice(0, MAX_PAGE_CHARS), complete: content.length <= MAX_PAGE_CHARS };
      },
    }),
  ];
}

async function postJson(url: string, apiKey: string, body: unknown, signal: AbortSignal): Promise<Record<string, unknown>> {
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
      body: JSON.stringify(body),
      signal,
    });
    if (!response.ok) throw new ToolError(FAILURES[response.status] ?? `the web service answered HTTP ${response.status}`);
    const answer: unknown = await response.json();
    if (!isRecord(answer)) throw new ToolError("the web service sent an unreadable answer");
    return answer;
  } catch (error) {
    if (error instanceof ToolError || signal.aborted) throw error;
    throw new ToolError("the web service could not be reached", { cause: error });
  }
}

function isWebAddress(text: string): boolean {
  const url = URL.parse(text);
  return url !== null && ["http:", "https:"].includes(url.protocol);
}

function recordsIn(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) throw new ToolError("the web service sent an unreadable answer");
  return value.filter(isRecord);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}
