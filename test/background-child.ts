import { appendFileSync } from "node:fs";
import { BackgroundHelpers, defineTool, object, Risk, riskPolicy, ScriptedModel, SqliteStore } from "../src/index.ts";

const [db = "", log = ""] = process.argv.slice(2);
const store = new SqliteStore(db);
const save = defineTool({
  name: "save", description: "Save.", parameters: object({}), risk: Risk.Personal,
  run() {
    appendFileSync(log, "saved\n");
    process.exit(9);
  },
});
await store.addTask({ id: "task", sessionId: "chat", actor: "me", goal: "save", writes: true });
new BackgroundHelpers({
  store, tools: [save], model: new ScriptedModel([[["save", {}]]]), policy: riskPolicy({ auto: Risk.Personal }), pollMs: 5, limits: { leaseMs: 300 },
}).start();
setTimeout(() => {}, 10_000);
