import { tools } from "../../examples/shop.ts";
import type { Tool } from "../../src/index.ts";
import type { Text } from "../text/en.ts";
import { printableLine } from "./printable.ts";

export function orderTools(text: Text): Tool[] {
  return tools.map((tool) => tool.summary ? { ...tool, summary: ({ id }) => text.approvals.cancelOrder(printableLine(id)) } : tool);
}
