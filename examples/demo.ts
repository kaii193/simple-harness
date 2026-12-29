// Runs without an API key: the model's replies are scripted, everything else is real.
import { Harness, ScriptedModel } from "../src/index.ts";
import { orderIsCancelled, orders, tools } from "./shop.ts";

const model = new ScriptedModel([
  "Đã huỷ đơn A1 rồi ạ.", // a false claim: the verifier catches it
  [["get_order", { id: "A1" }]],
  [["cancel_order", { id: "A1" }]], // needs a person
  "Đơn A1 đã được huỷ.",
]);

const harness = new Harness({
  model, tools, verifier: orderIsCancelled("A1"),
  sinks: [({ kind, data }) => console.log(`  ${kind.padEnd(19)} ${JSON.stringify(data)}`)],
});
const me = { actor: "an" };

console.log("Yêu cầu: huỷ đơn A1");
const waiting = await harness.run("Huỷ đơn A1 giúp mình", me);
console.log(`\nDừng chờ người: ${waiting.approval?.summary}   (đơn đang: ${orders.get("A1")?.status})\nNgười bấm: Có`);

const result = await harness.answer(waiting.sessionId, waiting.approval!.id, true, me);
console.log(`\nKết quả: ${result.status} | ${result.text}\nBiên nhận: ${JSON.stringify(result.receipts)}`);
