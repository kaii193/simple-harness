import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { connectMcp, Harness, type McpServer, ScriptedModel } from "../src/index.ts";

const script = fileURLToPath(new URL("./mcp-server.ts", import.meta.url));
const server = (mode: string, more: Partial<McpServer> = {}): McpServer => ({ command: process.execPath, args: [script, mode], ...more });

for (const mode of ["modern", "legacy", "exits"]) {
  test(`a ${mode} MCP server: tools are listed, called after approval, and their failures reach the model`, async (t) => {
    const connection = await connectMcp("my server", server(mode));
    t.after(() => connection.close());
    assert.deepEqual(connection.tools.map(({ name }) => name),
      ["my_server__echo", "my_server__fail_now", "my_server__die", "my_server__wait", "my_server__env"]);
    const model = new ScriptedModel([[["my_server__echo", { text: "hi" }]], [["my_server__fail_now", {}]], [["my_server__die", {}]], [["my_server__echo", { text: "back" }]], "end"]);
    const harness = new Harness({ model, tools: connection.tools });
    let result = await harness.run("go", { actor: "an" });
    assert.equal(result.status, "waiting");
    while (result.approval) result = await harness.answer(result.sessionId, result.approval.id, true, { actor: "an" });
    assert.deepEqual(result.receipts.map(({ outcome, result: value }) => [outcome, value]), [
      ["done", "echo hi\n[image left out]"], ["failed", "no luck"],
      ["unknown", "the MCP server stopped before it answered"], ["done", "echo back\n[image left out]"]]);
  });
}

test("an MCP server gets only the keys it was given, and only the chosen tools are offered", async (t) => {
  process.env.SECRET_FOR_TEST = "leaked";
  const connection = await connectMcp("s", server("legacy", { env: { GIVEN: "yes" }, only: ["env"], readOnly: ["env"] }));
  t.after(() => {
    delete process.env.SECRET_FOR_TEST;
    connection.close();
  });
  const model = new ScriptedModel([[["s__env", {}]], "end"]);
  const result = await new Harness({ model, tools: connection.tools }).run("go", { actor: "an" });
  assert.equal(result.status, "done");
  assert.match(model.requests[1]!.messages.at(-1)!.content, /none.*yes/);
  assert.equal(model.requests[0]!.tools.length, 1);
});

test("a slow MCP call stops at the deadline and the server can still be used", async (t) => {
  const connection = await connectMcp("s", server("modern", { readOnly: ["wait", "echo"] }));
  t.after(() => connection.close());
  const model = new ScriptedModel([[["s__wait", {}]], [["s__echo", { text: "x" }]], "end"]);
  await new Harness({ model, tools: connection.tools, limits: { toolTimeoutMs: 100 } }).run("go", { actor: "an" });
  assert.match(model.requests[1]!.messages.at(-1)!.content, /no answer after 100 ms/);
  assert.match(model.requests[2]!.messages.at(-1)!.content, /echo x/);
});

test("a command that does not exist is reported", async () => {
  await assert.rejects(connectMcp("s", { command: "no-such-command-here.exe" }), /could not be started/);
});
