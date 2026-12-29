import { type Model, type Sink, subagentTool, type Tool } from "../../src/index.ts";

const READ_ONLY = new Set(["list_files", "read_file"]);

export function fileHelper(model: Model, tools: readonly Tool[], sinks: Sink[]): Tool {
  return subagentTool({
    name: "look_through_files",
    description: "Let a helper read many files (more than 5) and answer one question about them. It costs extra, so read few files yourself.",
    model,
    tools: tools.filter(({ name }) => READ_ONLY.has(name)),
    system: "You read files in the user's workspace to answer one question for another assistant. Answer briefly, with the file names your facts come from.",
    sinks,
    limits: { maxSteps: 25, maxTokens: 150_000, maxToolChars: 60_000 },
  });
}
