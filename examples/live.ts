// With a real model: LLM_BASE_URL=... LLM_API_KEY=... LLM_MODEL=... npm run live
import { createInterface } from "node:readline/promises";
import { ChatCompletionsModel, Harness, jsonlSink, type RunResult, SqliteStore } from "../src/index.ts";
import { tools } from "./shop.ts";

const harness = new Harness({
  model: ChatCompletionsModel.fromEnv(), tools, store: new SqliteStore("live.db"), sinks: [jsonlSink("live.jsonl")],
  system: "You help a customer with their orders. Answer in the customer's language, briefly.",
});
const options = { actor: "me", onText: (text: string) => process.stdout.write(text) };
const terminal = createInterface({ input: process.stdin, output: process.stdout });
terminal.on("close", () => process.exit()); // also on Ctrl+D

let last: RunResult | undefined;
console.log("Thử: \"huỷ đơn A1\". Gõ exit để thoát.");
for (;;) {
  const text = (await terminal.question("\n> ")).trim();
  if (text === "exit") break;
  if (!text) continue;
  last = last ? await harness.send(last.sessionId, text, options) : await harness.run(text, options);
  while (last.approval) {
    const yes = (await terminal.question(`\n[Xác nhận] ${last.approval.summary} (c/k) `)).trim().toLowerCase() === "c";
    last = await harness.answer(last.sessionId, last.approval.id, yes, options);
  }
  if (last.status !== "done") console.log(`\n[${last.status}] ${last.error}`);
}
terminal.close();
