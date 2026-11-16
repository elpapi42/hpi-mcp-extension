import test from "node:test";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { cp, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createModels, fauxProvider, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { getCurrentTools } from "@earendil-works/pi-ai/utils/transcript";
import { Runtime } from "../../../packages/sdk/dist/daemon/harness.js";
import { Activities } from "../../../packages/sdk/dist/daemon/activities.js";
import { mcpServer } from "./fixtures/http.mjs";

async function install(cwd, url) {
  const folder = join(cwd, ".hpi", "extensions", "mcp");
  const source = fileURLToPath(new URL("../", import.meta.url));
  await cp(source, folder, { recursive: true, filter: (path) => !path.includes("node_modules") && !path.includes("/test") });
  await symlink(join(source, "node_modules"), join(folder, "node_modules"));
  const codemode = join(cwd, ".hpi", "extensions", "codemode");
  await mkdir(codemode, { recursive: true });
  await writeFile(join(codemode, "index.mjs"), `
    import {createCodemodeExtension} from '@earendil-works/pi-durable/codemode';
    import {CodemodeSandbox} from '@earendil-works/pi-codemode';
    export default createCodemodeExtension({sandbox:new CodemodeSandbox()});`);
  await writeFile(join(cwd, ".hpi", "mcp.json"), JSON.stringify({ mcpServers: { test: { url } } }));
  return folder;
}

test("an installed native extension exposes only codemode and streams its nested MCP call through Headless Pi", { timeout: 20000 }, async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "hpi-mcp-native-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const old = process.env.XDG_DATA_HOME;
  process.env.XDG_DATA_HOME = join(cwd, "private");
  t.after(() => { if (old === undefined) delete process.env.XDG_DATA_HOME; else process.env.XDG_DATA_HOME = old; });
  const server = await mcpServer({ oauth: true, clientCredentials: true }); t.after(() => server.close());
  const folder = await install(cwd, server.url);
  await writeFile(join(cwd, ".hpi", "mcp.json"), JSON.stringify({ mcpServers: { test: { url: server.url,
    oauth: { grantType: "client_credentials", tokenUrl: `${server.base}/token`, clientId: "fixture-client", clientSecret: "SECRET_CLIENT" } } } }));
  const models = createModels();
  const faux = fauxProvider(); models.setProvider(faux.provider);
  let offered;
  faux.setResponses([
    (context) => { offered = getCurrentTools(context.messages).map((tool) => tool.name);
      return fauxAssistantMessage(fauxToolCall("codemode", {
        code: `const value = await tools.mcp__test__echo({value:'from-codemode'}); text(value);`,
      }, { id: "code-call" }), { stopReason: "toolUse" }); },
    fauxAssistantMessage("done"),
  ]);
  const events = [];
  const activities = new Activities((event) => events.push(event), () => assert.fail("Unexpected overflow"));
  const spec = { cwd, desired: "running" };
  const runtime = await Runtime.open(join(cwd, "session.sqlite"), spec, models, { activities });
  t.after(() => runtime.close());
  const imported = await import(pathToFileURL(join(folder, "runtime.mjs")));
  // Inspect the same native module through a disposable instance for explicit cleanup.
  const check = await imported.createExtension({ cwd });
  await check.close();
  const conversation = await runtime.create(spec, { model: "faux/faux-1" });
  assert.equal((await runtime.send(conversation.id, "use the fictional MCP tool", { requestId: "native-mcp", wait: true })).settlement.status, "done");
  assert.deepEqual(offered, ["codemode"]);
  assert.equal(server.calls.length, 1);
  assert.equal(server.calls[0].arguments.value, "from-codemode");
  const call = events.find((event) => event.type === "tool_call" && event.name === "mcp__test__echo");
  assert.ok(call?.parentCallId);
  assert.ok(events.some((event) => event.type === "tool_result" && event.callId === call.callId));
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall("mcp__test__echo", { value: "direct-is-forbidden" }, { id: "forbidden" }), { stopReason: "toolUse" }),
    fauxAssistantMessage("done"),
  ]);
  await runtime.send(conversation.id, "try a direct call", { requestId: "native-forbidden", wait: true });
  assert.equal(server.calls.length, 1);
  assert.ok(events.some((event) => event.type === "tool_result" && event.callId === "forbidden" && event.error));
  // A failed MCP call resolves with { error }: the script reads it and goes on.
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall("codemode", { code:
      "const failed = await tools.mcp__test__fail({}); text('failed: ' + failed.error); await tools.mcp__test__echo({value:'after-failure'});" }, { id: "code-error" }), { stopReason: "toolUse" }),
    fauxAssistantMessage("The MCP tool failed"),
  ]);
  await runtime.send(conversation.id, "exercise a tool failure", { requestId: "native-error", wait: true });
  assert.equal(server.calls.length, 3);
  assert.deepEqual(server.calls.slice(-2).map((call) => call.name), ["fail", "echo"]);
  assert.equal(server.calls.at(-1).arguments.value, "after-failure");
  const scripted = events.find((event) => event.type === "tool_result" && event.callId === "code-error");
  assert.ok(scripted && !scripted.error, "the script completed");
  assert.match(JSON.stringify(scripted), /failed: A fictional tool failure/);
});

test("after a process crash Durable restores registrations before recovery and does not repeat the interrupted MCP call", { timeout: 20000 }, async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "hpi-mcp-crash-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const server = await mcpServer(); t.after(() => server.close());
  await install(cwd, server.url);
  const worker = fileURLToPath(new URL("./fixtures/durable-worker.mjs", import.meta.url));
  const env = { ...process.env, XDG_DATA_HOME: join(cwd, "private") };
  const child = spawn(process.execPath, [worker, cwd, "first"], { env, stdio: ["ignore", "pipe", "pipe"] });
  let errorOutput = "";
  child.stderr.on("data", (chunk) => { errorOutput += chunk; });
  const exited = new Promise((done) => child.once("exit", done));
  t.after(async () => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); await exited; });
  await new Promise((done, fail) => {
    const deadline = setTimeout(() => { clearInterval(poll); fail(new Error(`MCP call did not start: ${errorOutput}`)); }, 10000);
    const poll = setInterval(() => {
      if (server.calls.some((call) => call.name === "wait")) { clearTimeout(deadline); clearInterval(poll); done(); }
    }, 10);
  });
  child.kill("SIGKILL");
  await exited;
  const recovered = await promisify(execFile)(process.execPath, [worker, cwd, "recover"], { env, timeout: 10000 });
  assert.ok(recovered.stdout.split("\n").filter(Boolean).map(JSON.parse).some((item) => item.settlement === "done"));
  assert.equal(server.calls.filter((call) => call.name === "wait").length, 1);
});
