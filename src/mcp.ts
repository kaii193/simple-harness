import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { createInterface } from "node:readline";
import type { ObjectSchema } from "./schema.ts";
import { OutcomeUnknown, type Tool, ToolError } from "./tools.ts";
import { type Args, Risk } from "./types.ts";

export interface McpServer {
  command: string;
  args?: readonly string[];
  env?: Readonly<Record<string, string>>;
  only?: readonly string[];
  readOnly?: readonly string[];
}

export interface McpConnection {
  tools: Tool[];
  close(): void;
}

interface Answer {
  result?: any;
  error?: { code?: number; message?: string; data?: any };
}

type Dialect = "modern" | "legacy";

const MODERN_VERSION = "2026-07-28";
const LEGACY_VERSION = "2025-11-25";
const LEGACY_VERSIONS = new Set([LEGACY_VERSION, "2025-06-18", "2025-03-26", "2024-11-05"]);
const CLIENT = { name: "agent-harness", version: "0.1.0" };
const UNSUPPORTED_VERSION = -32022;
const UNKNOWN_METHOD = -32601;
const REFUSED_BEFORE_RUNNING = new Set([UNKNOWN_METHOD, -32602, -32600]);
const PROBE_MS = 10_000;
const MAX_NAME_CHARS = 64;
const MAX_DESCRIPTION_CHARS = 1_000;
const MAX_LIST_PAGES = 20;
const PASSED_ON = [
  "PATH", "Path", "PATHEXT", "SystemRoot", "SystemDrive", "ComSpec", "TEMP", "TMP", "TMPDIR", "HOME", "USERPROFILE",
  "APPDATA", "LOCALAPPDATA", "ProgramFiles", "LANG",
];

export async function connectMcp(name: string, server: McpServer, { connectMs = 30_000 } = {}): Promise<McpConnection> {
  let link = await Link.open(server, connectMs);
  let isClosed = false;
  const liveLink = async () => {
    if (link.isOver && !isClosed) link = await Link.open(server, connectMs);
    return link;
  };
  try {
    const wanted = server.only && new Set(server.only);
    const listed = (await link.listTools()).filter((tool) => !wanted || wanted.has(tool.name));
    const names = listed.map((tool) => toolName(name, tool.name));
    const clash = names.find((each, index) => names.indexOf(each) !== index);
    if (clash) throw new Error(`two tools of this server would both be called ${clash}`);
    const tools = listed.map((tool, index): Tool => ({
      name: names[index]!,
      description: String(tool.description ?? tool.name).slice(0, MAX_DESCRIPTION_CHARS),
      parameters: tool.inputSchema as ObjectSchema,
      checksItself: true,
      risk: server.readOnly?.includes(tool.name) ? Risk.Read : Risk.Sensitive,
      async run(args: Args, { signal }) {
        return contentOf(await (await liveLink()).ask("tools/call", { name: tool.name, arguments: args }, signal));
      },
    }));
    return {
      tools,
      close() {
        isClosed = true;
        link.close();
      },
    };
  } catch (error) {
    link.close();
    throw error;
  }
}

class Link {
  readonly #child: ChildProcessWithoutNullStreams;
  readonly #waiting = new Map<number, (answer: Answer | null) => void>();
  #dialect: Dialect = "modern";
  #lastId = 0;
  isOver = false;

  private constructor(server: McpServer) {
    this.#child = start(server);
    this.#child.stderr.resume();
    this.#child.stdin.on("error", () => {});
    this.#child.on("error", () => this.#end());
    this.#child.on("close", () => this.#end());
    createInterface({ input: this.#child.stdout }).on("line", (line) => this.#take(line));
  }

  static async open(server: McpServer, connectMs: number): Promise<Link> {
    const signal = AbortSignal.timeout(connectMs);
    const first = new Link(server);
    if (await first.#agree(signal)) return first;
    first.close();
    if (signal.aborted) throw new Error("the server did not answer in time");
    const second = new Link(server);
    if (await second.#greet(signal)) return second;
    second.close();
    throw new Error("the server could not be started or speaks an unknown version");
  }

  close(): void {
    this.#child.stdin.end();
    this.#child.kill();
  }

  async listTools(): Promise<any[]> {
    const tools: any[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_LIST_PAGES; page++) {
      const result = await this.ask("tools/list", cursor === undefined ? {} : { cursor }, AbortSignal.timeout(PROBE_MS));
      tools.push(...(result?.tools ?? []));
      cursor = result?.nextCursor;
      if (cursor === undefined || cursor === null) return tools;
    }
    throw new Error("the server lists too many tools");
  }

  async ask(method: string, params: Args, signal: AbortSignal): Promise<any> {
    const answer = await this.#request(method, params, signal);
    if (!answer) throw new OutcomeUnknown("the MCP server stopped before it answered");
    if (!answer.error) return answer.result;
    const { code, message = "no reason given" } = answer.error;
    if (code !== undefined && REFUSED_BEFORE_RUNNING.has(code)) throw new ToolError(`the MCP server refused the call: ${message}`);
    throw new OutcomeUnknown(`the MCP server failed: ${message}`);
  }

  async #agree(signal: AbortSignal): Promise<boolean> {
    const discovery = this.#request("server/discover", {}, signal);
    const early = await Promise.race([discovery, this.#pause(PROBE_MS, signal)]);
    if (early !== "late" && isModern(early)) return true;
    if (this.isOver) return false;
    if (await this.#greet(signal)) return true;
    this.#dialect = "modern";
    return early === "late" && isModern(await discovery);
  }

  async #greet(signal: AbortSignal): Promise<boolean> {
    this.#dialect = "legacy";
    const answer = await this.#request("initialize", { protocolVersion: LEGACY_VERSION, capabilities: {}, clientInfo: CLIENT }, signal);
    if (!LEGACY_VERSIONS.has(answer?.result?.protocolVersion)) return false;
    this.#send({ method: "notifications/initialized" });
    return true;
  }

  #pause(ms: number, signal: AbortSignal): Promise<"late"> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve("late"), ms);
      timer.unref();
      signal.addEventListener("abort", () => resolve("late"), { once: true });
    });
  }

  #request(method: string, params: Args, signal: AbortSignal): Promise<Answer | null> {
    if (this.isOver || signal.aborted) return Promise.resolve(null);
    const id = ++this.#lastId;
    const _meta = {
      "io.modelcontextprotocol/protocolVersion": MODERN_VERSION,
      "io.modelcontextprotocol/clientInfo": CLIENT,
      "io.modelcontextprotocol/clientCapabilities": {},
    };
    return new Promise((resolve) => {
      const finish = (answer: Answer | null) => {
        this.#waiting.delete(id);
        signal.removeEventListener("abort", cancel);
        resolve(answer);
      };
      const cancel = () => {
        if (method !== "initialize") this.#send({ method: "notifications/cancelled", params: { requestId: id } });
        finish(null);
      };
      this.#waiting.set(id, finish);
      signal.addEventListener("abort", cancel, { once: true });
      this.#send({ id, method, params: this.#dialect === "modern" ? { ...params, _meta } : params });
    });
  }

  #take(line: string): void {
    const message = parsed(line);
    if (!message) return;
    if (message.method === undefined) {
      this.#waiting.get(message.id)?.(message);
      return;
    }
    if (message.id === undefined) return;
    const reply = message.method === "ping" ? { result: {} } : { error: { code: UNKNOWN_METHOD, message: "not supported" } };
    this.#send({ id: message.id, ...reply });
  }

  #send(message: Record<string, unknown>): void {
    if (!this.isOver) this.#child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  }

  #end(): void {
    this.isOver = true;
    for (const finish of [...this.#waiting.values()]) finish(null);
  }
}

function start({ command, args = [], env = {} }: McpServer): ChildProcessWithoutNullStreams {
  const passed = Object.fromEntries(PASSED_ON.flatMap((key) => process.env[key] === undefined ? [] : [[key, process.env[key]]]));
  const needsShell = process.platform === "win32" && !/\.(exe|com)$/i.test(command) && command !== process.execPath;
  const options = { env: { ...passed, ...env }, windowsHide: true };
  if (!needsShell) return spawn(command, args, options);
  const quoted = (part: string) => /[\s&|<>^()]/.test(part) ? `"${part}"` : part;
  return spawn([command, ...args].map(quoted).join(" "), { ...options, shell: true });
}

function isModern(answer: Answer | null): boolean {
  if (answer?.error?.code === UNSUPPORTED_VERSION) throw new Error("the server speaks only newer or unknown versions of MCP");
  const versions: unknown = answer?.result?.supportedVersions;
  return Array.isArray(versions) && versions.includes(MODERN_VERSION);
}

function toolName(server: string, tool: string): string {
  return `${server}__${tool}`.replaceAll(/[^\w-]/g, "_").slice(0, MAX_NAME_CHARS);
}

function contentOf(result: any): string {
  if (result?.resultType && result.resultType !== "complete") throw new ToolError("the MCP server asked for more input, which is not supported");
  const parts: any[] = Array.isArray(result?.content) ? result.content : [];
  const texts = parts.map((part) => part.type === "text" ? String(part.text)
    : part.type === "resource_link" ? `[link: ${part.uri}]`
    : part.type === "resource" && typeof part.resource?.text === "string" ? part.resource.text
    : `[${part.type} left out]`);
  const text = texts.length ? texts.join("\n") : JSON.stringify(result?.structuredContent ?? null);
  if (result?.isError) throw new ToolError(text);
  return text;
}

function parsed(line: string): any {
  try {
    const message: unknown = JSON.parse(line);
    return typeof message === "object" && message !== null && !Array.isArray(message) ? message : null;
  } catch {
    return null;
  }
}
