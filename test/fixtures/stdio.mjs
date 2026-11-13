import { createInterface } from "node:readline";
import { appendFileSync } from "node:fs";

if (process.env.MCP_FIXTURE_PID_FILE) appendFileSync(process.env.MCP_FIXTURE_PID_FILE, `${process.pid}\n`);
const reader = createInterface({ input: process.stdin });
reader.on("line", (line) => {
  const request = JSON.parse(line);
  if (request.id === undefined) return;
  let result;
  if (request.method === "initialize") result = { protocolVersion: request.params.protocolVersion,
    capabilities: { tools: {} }, serverInfo: { name: "stdio-fixture", version: "1" } };
  else if (request.method === "tools/list") result = { tools: [{ name: "where", description: "Return the working directory",
    inputSchema: { type: "object" } }] };
  else if (request.method === "tools/call") result = { content: [{ type: "text", text: process.cwd() }] };
  else result = {};
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }) + "\n");
});
reader.on("close", () => process.exit(0));
