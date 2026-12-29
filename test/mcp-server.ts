import { createInterface } from "node:readline";

const mode = process.argv[2];
const send = (message: object) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
let isReady = mode === "modern";
console.log("a line that is not JSON");
createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  const answer = (result: object) => send({ id, result: { ...(mode === "modern" && { resultType: "complete" }), ...result } });
  const refuse = (code: number, message: string) => send({ id, error: { code, message } });
  if (mode === "exits" && !isReady && method !== "initialize") process.exit(1);
  if (method === "server/discover" && mode === "modern") return answer({ supportedVersions: ["2026-07-28"] });
  if (method === "initialize" && mode !== "modern") {
    isReady = mode === "exits";
    send({ id: "from-server", method: "ping" });
    return answer({ protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "fake", version: "1" } });
  }
  if (method === "notifications/initialized") isReady = true;
  if (id === undefined || method === undefined) return;
  const hasMeta = params?._meta?.["io.modelcontextprotocol/protocolVersion"] === "2026-07-28";
  if (!isReady || (mode === "modern") !== hasMeta) return refuse(-32600, "wrong handshake");
  if (method === "tools/list") {
    const tool = (name: string) => ({ name, description: `Does ${name}.`, inputSchema: { type: "object", properties: { text: { anyOf: [{ type: "string" }] } } } });
    return params.cursor === "" ? answer({ tools: [tool("die"), tool("wait"), tool("env")] }) : answer({ tools: [tool("echo"), tool("fail.now")], nextCursor: "" });
  }
  if (method !== "tools/call") return refuse(-32601, "unknown");
  if (params.name === "echo") return answer({ content: [{ type: "text", text: `echo ${params.arguments.text}` }, { type: "image", data: "", mimeType: "image/png" }] });
  if (params.name === "fail.now") return answer({ content: [{ type: "text", text: "no luck" }], isError: true });
  if (params.name === "env") return answer({ content: [{ type: "text", text: JSON.stringify([process.env.SECRET_FOR_TEST ?? "none", process.env.GIVEN ?? "none"]) }] });
  if (params.name === "die") process.exit(1);
});
