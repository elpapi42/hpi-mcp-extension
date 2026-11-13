import { join } from "node:path";
import { createModels, fauxProvider, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { Runtime } from "../../../../packages/sdk/dist/daemon/harness.js";

const [cwd, mode] = process.argv.slice(2);
const models = createModels();
const faux = fauxProvider(); models.setProvider(faux.provider);
const spec = { cwd, desired: "running" };
if (mode === "first") faux.setResponses([
  fauxAssistantMessage(fauxToolCall("codemode", { code: "await tools.mcp__test__wait({});" }, { id: "durable-code" }), { stopReason: "toolUse" }),
]);
else faux.setResponses([fauxAssistantMessage("Recovered after the interrupted MCP operation")]);
const runtime = await Runtime.open(join(cwd, "recovery.sqlite"), spec, models);
runtime.resume();
const conversation = mode === "first" ? await runtime.create(spec, { model: "faux/faux-1" }) : (await runtime.list()).items[0];
process.stdout.write(JSON.stringify({ conversationId: conversation.id }) + "\n");
const receipt = await runtime.send(conversation.id, "exercise an interrupted MCP call", { requestId: "mcp-crash-proof", wait: true });
process.stdout.write(JSON.stringify({ settlement: receipt.settlement.status }) + "\n");
await runtime.close();
