import { riskOf, type Tool } from "./tools.ts";
import { type Args, Risk, type Session } from "./types.ts";

export type Decision = { action: "allow" | "ask" } | { action: "deny"; reason: string };

/** Decides before every call. If it throws, the call is refused. */
export type Policy = (tool: Tool, args: Args, session: Readonly<Session>) => Decision | Promise<Decision>;

/** Up to `auto` runs at once, up to `ask` needs a person, anything above is refused. */
export function riskPolicy({ auto = Risk.Read, ask = Risk.Sensitive }: { auto?: Risk; ask?: Risk } = {}): Policy {
  return (tool, args) => {
    const risk = riskOf(tool, args);
    if (risk <= auto) return { action: "allow" };
    if (risk <= ask) return { action: "ask" };
    return { action: "deny", reason: "the agent never runs this action; the person must do it themselves" };
  };
}
