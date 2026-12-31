import { defineTool, object, OutcomeUnknown, Risk, ToolError, type Verifier } from "../src/index.ts";

/** A pretend backend, so the examples can check the world instead of the wording. */
export const orders = new Map([["A1", { item: "Bàn phím", status: "open" }], ["A2", { item: "Chuột", status: "shipped" }]]);

const id = { type: "string", minLength: 1 } as const;

export const tools = [
  defineTool({
    name: "get_order",
    description: "Read one order.",
    parameters: object({ id }, ["id"]),
    risk: Risk.Read,
    run: ({ id }) => orders.get(id) ?? Promise.reject(new ToolError("no such order")),
  }),
  defineTool({
    name: "cancel_order",
    description: "Cancel an open order.",
    parameters: object({ id }, ["id"]),
    risk: Risk.Sensitive,
    idempotent: true,
    summary: ({ id }) => `Huỷ đơn ${id} (${orders.get(id)?.item ?? "không rõ"})?`,
    run({ id }) {
      const order = orders.get(id);
      if (order?.status !== "open") throw new ToolError("only an open order can be cancelled");
      order.status = "cancelled";
      // Read back: say it is done only when the backend agrees.
      if (orders.get(id)?.status !== "cancelled") throw new OutcomeUnknown("the order was not updated");
      return { id, status: "cancelled" };
    },
  }),
];

export const orderIsCancelled = (id: string): Verifier => () =>
  orders.get(id)?.status === "cancelled" ? { ok: true } : { ok: false, feedback: `order ${id} is still open` };
