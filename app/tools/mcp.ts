import { existsSync, readFileSync } from "node:fs";
import { connectMcp, type McpServer, type Tool } from "../../src/index.ts";
import type { Text } from "../text/en.ts";
import { printable, printableLine } from "./printable.ts";

export interface McpTools {
  tools: Tool[];
  problems: string[];
}

export async function mcpTools(path: string, { approvals, start }: Text): Promise<McpTools> {
  if (!existsSync(path)) return { tools: [], problems: [] };
  const servers = serversIn(path);
  if (!servers) return { tools: [], problems: [start.mcpUnreadable(path)] };
  const found = await Promise.all(Object.entries(servers).map(async ([name, server]): Promise<McpTools> => {
    try {
      const { tools } = await connectMcp(name, server);
      return { tools: tools.map((tool) => ({ ...tool, summary: (args) => approvals.useMcp(tool.name, printable(JSON.stringify(args, null, 2))) })), problems: [] };
    } catch (error) {
      return { tools: [], problems: [start.mcpFailed(printableLine(name), error instanceof Error ? printableLine(error.message) : "")] };
    }
  }));
  return { tools: found.flatMap(({ tools }) => tools), problems: found.flatMap(({ problems }) => problems) };
}

function serversIn(path: string): Record<string, McpServer> | null {
  try {
    const { mcpServers } = JSON.parse(readFileSync(path, "utf8"));
    const isUsable = Object.values(mcpServers as Record<string, McpServer>).every(({ command }) => typeof command === "string");
    return isUsable ? mcpServers : null;
  } catch {
    return null;
  }
}
