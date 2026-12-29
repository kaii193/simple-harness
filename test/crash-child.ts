// Run by harness.test.ts: the process dies in the middle of a write.
import { appendFileSync } from "node:fs";
import { defineTool, Harness, object, Risk, riskPolicy, ScriptedModel, SqliteStore } from "../src/index.ts";

const [db = "", log = "", idempotent] = process.argv.slice(2);

const pay = defineTool({
  name: "pay", description: "", parameters: object({}), risk: Risk.Personal, idempotent: idempotent === "true",
  run(_args, context) {
    appendFileSync(log, `${context.idempotencyKey}\n`);
    process.exit(9);
  },
});

await new Harness({
  model: new ScriptedModel([[["pay", {}]]]), tools: [pay], store: new SqliteStore(db),
  policy: riskPolicy({ auto: Risk.Personal }),
}).run("pay", { actor: "an", sessionId: "s" });
