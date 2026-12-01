import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { chmod, mkdtemp, mkdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { credentialStore } from "../auth.mjs";
import { atomicJson, locations, readConfig, resolvedEntry } from "../files.mjs";
import { setupServer } from "../manage.mjs";
import { createExtension, MCP_OUTPUT_MAX_BYTES } from "../runtime.mjs";
import { mcpServer } from "./fixtures/http.mjs";

const exec = promisify(execFile);
const cli = fileURLToPath(new URL("../manage.mjs", import.meta.url));
const stdio = fileURLToPath(new URL("./fixtures/stdio.mjs", import.meta.url));

async function project(t) {
  const root = await mkdtemp(join(tmpdir(), "hpi-mcp-test-"));
  const before = process.env.XDG_DATA_HOME;
  process.env.XDG_DATA_HOME = join(root, "private");
  t.after(async () => {
    if (before === undefined) delete process.env.XDG_DATA_HOME;
    else process.env.XDG_DATA_HOME = before;
    await rm(root, { recursive: true, force: true });
  });
  const cwd = join(root, "project");
  await mkdir(cwd);
  const paths = await locations(cwd);
  return { cwd, paths, root,
    run: (...args) => exec(process.execPath, [cli, "--workspace", cwd, "--json", ...args], { env: process.env, timeout: 10000 }),
    write: (mcpServers) => atomicJson(paths.config, { mcpServers }) };
}

test("add, list, remove: public HTTP setup persists only after success and requires no provider list", async (t) => {
  const p = await project(t);
  const server = await mcpServer(); t.after(() => server.close());
  const added = JSON.parse((await p.run("add", "unknown-server", server.url)).stdout);
  assert.deepEqual(added, { name: "unknown-server", tools: 4, authentication: "none", restartRequired: true });
  assert.deepEqual(await readConfig(p.paths.config), { mcpServers: { "unknown-server": { url: server.url } } });
  assert.equal((await stat(p.paths.config)).mode & 0o777, 0o600);
  assert.equal(JSON.parse((await p.run("list")).stdout)[0].name, "unknown-server");
  await assert.rejects(p.run("add", "unknown-server", server.url), (error) => JSON.parse(error.stderr).error.code === "server_exists");
  await assert.rejects(p.run("add", "bad", "unix:///tmp/socket"), (error) => JSON.parse(error.stderr).error.code === "invalid_config");
  await assert.rejects(p.run("add", "bad", `${server.base}/missing`));
  assert.equal(Object.keys((await readConfig(p.paths.config)).mcpServers).length, 1);
  await p.run("remove", "unknown-server");
  await p.run("remove", "unknown-server");
  assert.deepEqual(await readConfig(p.paths.config), { mcpServers: {} });
});

test("runtime registers every server as codemode-only, keeps structured results, errors, and never retries an uncertain call", async (t) => {
  const p = await project(t);
  const server = await mcpServer(); t.after(() => server.close());
  await p.write({ a: { url: server.url }, b: { url: `${server.base}/disconnect` } });
  const runtime = await createExtension({ cwd: p.cwd }); t.after(() => runtime.close());
  assert.equal(runtime.extension.name, "mcp");
  assert.equal(runtime.extension.tools.length, 8);
  for (const tool of runtime.extension.tools) {
    assert.deepEqual(tool.callers, ["tools"]);
    assert.equal(tool.replay, "unsafe");
    assert.equal(tool.deferred, true);
  }
  const tool = (name) => runtime.extension.tools.find((tool) => tool.name === name);
  // A declared result may also be the error object; an undeclared one may be anything.
  assert.deepEqual(tool("mcp__a__echo").structuredOutputSchema.anyOf[1].required, ["error"]);
  assert.deepEqual(tool("mcp__a__echo").structuredOutputSchema.anyOf[0].required, ["value"]);
  assert.deepEqual(tool("mcp__a__fail").structuredOutputSchema, {});
  const result = await tool("mcp__a__echo").execute({ value: "fictional" }, {}, {});
  assert.deepEqual(result.structuredOutput, { value: "fictional" });
  const progress = [];
  await tool("mcp__a__echo").execute({ value: "progress" }, { output: (text) => progress.push(text) }, {});
  assert.deepEqual(progress, ["Half complete\n"]);
  // A failed call resolves with { error }, so a codemode script goes on and reads it.
  const failure = await tool("mcp__a__fail").execute({}, {}, {});
  assert.equal(failure.isError, true);
  assert.deepEqual(failure.structuredOutput, { error: "A fictional tool failure" });
  // Text up to 1 MB reaches a script whole; longer text keeps its start and its end around a marker.
  const whole = await tool("mcp__a__text").execute({ bytes: 600_000 }, {}, {});
  assert.equal(whole.structuredOutput, "é".repeat(300_000));
  assert.deepEqual(whole.output, [{ type: "text", text: "é".repeat(300_000) }]);
  const cut = await tool("mcp__a__text").execute({ bytes: MCP_OUTPUT_MAX_BYTES + 1000 }, {}, {});
  assert.equal(cut.structuredOutput, cut.output[0].text);
  assert.match(cut.structuredOutput, /^Warning: truncated output \(original size: 1049576 bytes, limit: 1048576 bytes\)\nTotal output lines: 1\n\né+…500 chars truncated…é+$/);
  assert.equal(Buffer.byteLength(cut.structuredOutput.split("\n\n")[1]) - Buffer.byteLength("…500 chars truncated…"), MCP_OUTPUT_MAX_BYTES);
  const lost = await tool("mcp__b__echo").execute({ value: "uncertain" }, {}, {});
  assert.equal(lost.isError, true);
  assert.match(lost.structuredOutput.error, /^Tool call failed for server b\b/);
  assert.equal(server.calls.filter((call) => call.arguments.value === "uncertain").length, 1);
  const controller = new AbortController();
  const pending = tool("mcp__a__wait").execute({}, {}, { abortSignal: controller.signal });
  setTimeout(() => controller.abort(), 20);
  await assert.rejects(pending);
  await p.write({ changed: { url: server.url } });
  assert.equal(runtime.extension.tools[0].name, "mcp__a__echo");
});

test("an expired session is replaced by a new one, and the call that met it runs once, on the new session", async (t) => {
  const p = await project(t);
  const server = await mcpServer({ sessions: true }); t.after(() => server.close());
  await p.write({ a: { url: server.url }, b: { url: `${server.base}/broken` } });
  const runtime = await createExtension({ cwd: p.cwd }); t.after(() => runtime.close());
  const tool = (name) => runtime.extension.tools.find((tool) => tool.name === name);
  assert.deepEqual((await tool("mcp__a__echo").execute({ value: "first" }, {}, {})).structuredOutput, { value: "first" });
  const opened = server.sessions;
  server.expireSessions();
  const result = await tool("mcp__a__echo").execute({ value: "after expiry" }, {}, {});
  assert.deepEqual(result.structuredOutput, { value: "after expiry" });
  assert.equal(server.sessions, opened + 1, "one new session");
  assert.equal(server.calls.filter((call) => call.arguments.value === "after expiry").length, 1, "the server ran the call once");
  assert.deepEqual((await tool("mcp__a__echo").execute({ value: "next" }, {}, {})).structuredOutput, { value: "next" });
  assert.equal(server.sessions, opened + 1, "later calls keep the new session");
  // Any other failure is still not retried.
  const broken = await tool("mcp__b__echo").execute({ value: "once" }, {}, {});
  assert.equal(broken.isError, true);
  assert.equal(server.calls.filter((call) => call.arguments.value === "once").length, 1);
});

test("the mcp section names each server's prefix, tool count, and description, and says how to find tools", async (t) => {
  const p = await project(t);
  const guided = await mcpServer({ instructions: "  Prefer echo for round trips.  " }); t.after(() => guided.close());
  const plain = await mcpServer(); t.after(() => plain.close());
  await p.write({ "my-server": { url: guided.url, description: " Fixture tools for tests. Main tools: echo. " }, plain: { url: plain.url } });
  const runtime = await createExtension({ cwd: p.cwd }); t.after(() => runtime.close());
  assert.equal(runtime.namespaces, undefined, "no codemode namespaces: Pi Durable 1.6.0 takes one per extension");
  assert.equal(runtime.extension.namespace, undefined);
  for (const prefix of ["mcp__my_server__", "mcp__plain__"])
    assert.equal(runtime.extension.tools.filter((tool) => tool.name.startsWith(prefix)).length, 4);
  assert.ok(runtime.extension.tools.every((tool) => tool.deferred === true), "deferred tools stay out of the codemode section");
  const [section] = runtime.extension.sections;
  assert.equal(section.key, "mcp");
  const text = section.render();
  assert.match(text, /^These MCP servers are connected\./);
  assert.ok(text.includes("- `my-server` (`mcp__my_server__`, 4 tools): Fixture tools for tests. Main tools: echo.\n- `plain` (`mcp__plain__`, 4 tools): fixture"));
  assert.ok(text.includes("`mcp__<server>__<tool>`"));
  assert.ok(text.includes('`searchTools("<server> <words>")`') && text.includes("`ALL_TOOLS`") && text.includes('`describeTool("<full name>")`'));
  assert.ok(!text.includes("describeNamespace") && !text.includes("namespace:"), "nothing points at namespaces");
  assert.ok(!text.includes("Prefer echo"), "server instructions stay out of the section");
  await p.write({});
  const empty = await createExtension({ cwd: p.cwd }); t.after(() => empty.close());
  assert.deepEqual(empty.extension.sections, []);
});

test("stdio starts in the workspace, passes environment references, and closes child processes", async (t) => {
  const p = await project(t);
  const pidFile = join(p.root, "pids");
  const config = { command: process.execPath, args: [stdio], env: { MCP_FIXTURE_PID_FILE: pidFile } };
  const result = await setupServer({ paths: p.paths, name: "local", entry: config });
  assert.equal(result.tools, 1);
  await p.write({ local: config });
  const runtime = await createExtension({ cwd: p.cwd });
  assert.equal((await runtime.extension.tools[0].execute({}, {}, {})).structuredOutput, p.cwd);
  await runtime.close();
  const pids = (await readFile(pidFile, "utf8")).trim().split("\n").map(Number);
  assert.equal(pids.length, 2);
  for (const pid of pids) assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  assert.equal(resolvedEntry("test", { ...config, env: { FOO: "${TEST_VALUE}" } }, p.cwd, { TEST_VALUE: "fiction" }).config.env.FOO, "fiction");
  assert.throws(() => resolvedEntry("test", { ...config, env: { FOO: "${UNSET}" } }, p.cwd, {}), { code: "missing_environment" });
});

test("OAuth discovers an unknown server, registers, checks PKCE, saves privately, and refreshes concurrently", async (t) => {
  const p = await project(t);
  const server = await mcpServer({ oauth: true }); t.after(() => server.close());
  const entry = { url: server.url };
  const result = await setupServer({ paths: p.paths, name: "any-provider", entry,
    ui: { authorize: server.authorize } });
  assert.equal(result.authentication, "oauth");
  assert.equal(server.registrations.length, 1);
  await p.write({ "any-provider": result.entry });
  const store = await credentialStore(p.paths, "any-provider", server.url);
  const credentials = await store.read();
  assert.match(credentials.oauth.tokens.access_token, /^SECRET_ACCESS_/);
  assert.equal((await stat(store.file)).mode & 0o777, 0o600);
  assert.equal((await stat(p.paths.credentials)).mode & 0o777, 0o700);
  assert.ok(!JSON.stringify(await readConfig(p.paths.config)).includes("SECRET_"));
  credentials.oauth.tokensExpireAt = Date.now() - 1;
  await store.write(credentials);
  const [a, b] = await Promise.all([createExtension({ cwd: p.cwd }), createExtension({ cwd: p.cwd })]);
  t.after(() => Promise.all([a.close(), b.close()]));
  assert.equal(server.refreshed, 1);
  assert.equal(server.issued, 2);
  const token = (await store.load()).tokens.access_token;
  assert.equal(token, "SECRET_ACCESS_2");
  await a.extension.tools[0].execute({ value: "authorized" }, {}, {});
  assert.equal(server.calls.at(-1).arguments.value, "authorized");
  assert.equal((await credentialStore(p.paths, "any-provider", `${server.base}/second`)).file === store.file, false);
  assert.equal(await (await credentialStore(p.paths, "any-provider", `${server.base}/second`)).load(), undefined);
  const expired = await store.read();
  expired.oauth.tokensExpireAt = Date.now() - 1;
  await store.write(expired);
  const source = `import {createExtension} from './runtime.mjs';
    const runtime = await createExtension({cwd:process.argv[1]});
    await runtime.extension.tools[0].execute({value:'cross-process'}, {}, {});
    await runtime.close();`;
  await Promise.all([1, 2].map(() => exec(process.execPath, ["--input-type=module", "-e", source, p.cwd],
    { cwd: fileURLToPath(new URL("../", import.meta.url)), env: process.env, timeout: 15000 })));
  assert.equal(server.refreshed, 2);
  assert.equal(server.issued, 3);
});

test("combined add performs OAuth before saving configuration, and remove deletes the saved credentials", async (t) => {
  const p = await project(t);
  const server = await mcpServer({ oauth: true }); t.after(() => server.close());
  const managed = fileURLToPath(new URL("./fixtures/managed.mjs", import.meta.url));
  const result = await exec(process.execPath, [managed, "--workspace", p.cwd, "--json", "add", "fresh", server.url],
    { env: process.env, timeout: 15000 });
  assert.equal(JSON.parse(result.stdout).authentication, "oauth");
  const store = await credentialStore(p.paths, "fresh", server.url);
  assert.ok((await store.load()).tokens);
  assert.deepEqual((await readConfig(p.paths.config)).mcpServers.fresh, { url: server.url });
  await p.run("remove", "fresh");
  assert.equal(await store.load(), undefined);
  assert.deepEqual((await readConfig(p.paths.config)).mcpServers, {});
  const a = await credentialStore(p.paths, "a", server.url);
  const ab = await credentialStore(p.paths, "a-b", server.url);
  await a.write({ headers: { Authorization: "Bearer SECRET_A" } });
  await ab.write({ headers: { Authorization: "Bearer SECRET_AB" } });
  await p.run("remove", "a");
  assert.deepEqual(await a.read(), {});
  assert.equal((await ab.read()).headers.Authorization, "Bearer SECRET_AB");
});

test("failed OAuth leaves configuration absent and does not save credentials or print provider bodies", async (t) => {
  const p = await project(t);
  const server = await mcpServer({ oauth: true, tokenError: true }); t.after(() => server.close());
  const managed = fileURLToPath(new URL("./fixtures/managed.mjs", import.meta.url));
  await assert.rejects(exec(process.execPath, [managed, "--workspace", p.cwd, "--json", "add", "failed", server.url],
    { env: process.env, timeout: 15000 }), (error) => {
    assert.equal(error.stdout, "");
    assert.ok(!error.stderr.includes("SECRET_"));
    return true;
  });
  await assert.rejects(stat(p.paths.config), { code: "ENOENT" });
  assert.deepEqual(await readConfig(p.paths.config), { mcpServers: {} });
  const store = await credentialStore(p.paths, "failed", server.url);
  assert.equal(await store.load(), undefined);
});

test("secret headers stay outside configuration and remain bound to their endpoint", async (t) => {
  const p = await project(t);
  const server = await mcpServer(); t.after(() => server.close());
  const entry = { url: `${server.base}/static` };
  const result = await setupServer({ paths: p.paths, name: "key", entry, headers: ["Authorization"],
    ui: { header: async () => "Bearer SECRET_API_KEY" } });
  assert.equal(result.authentication, "headers");
  assert.deepEqual(result.entry, entry);
  await p.write({ key: result.entry });
  const runtime = await createExtension({ cwd: p.cwd });
  t.after(() => runtime.close());
  await runtime.extension.tools[0].execute({ value: "header-authenticated" }, {}, {});
  assert.equal(server.calls.at(-1).arguments.value, "header-authenticated");
  assert.ok(!JSON.stringify(await readConfig(p.paths.config)).includes("SECRET_"));
});

test("real terminal completes browser OAuth, hides secret headers, restores echo, and cancels cleanly", async (t) => {
  const p = await project(t);
  const server = await mcpServer(); t.after(() => server.close());
  const protectedServer = await mcpServer({ oauth: true }); t.after(() => protectedServer.close());
  const bin = join(p.root, "bin"); await mkdir(bin);
  const opener = join(bin, "xdg-open");
  await writeFile(opener, `#!${process.execPath}\nfetch(process.argv[2]).then(r=>{if(!r.ok)process.exitCode=1}).catch(()=>{process.exitCode=1});\n`);
  await chmod(opener, 0o700);
  const driver = fileURLToPath(new URL("./fixtures/mcp-terminal.py", import.meta.url));
  for (const mode of ["oauth", "header", "cancel"]) {
    const url = mode === "oauth" ? protectedServer.url : `${server.base}/static`;
    const result = await exec("python3", [driver, process.execPath, cli, p.cwd, url, mode],
      { env: { ...process.env, PATH: bin + ":" + process.env.PATH }, timeout: 15000 });
    assert.equal(JSON.parse(result.stdout).passed, true);
  }
  const config = await readConfig(p.paths.config);
  assert.equal(Object.hasOwn(config.mcpServers, "tty-cancel"), false);
  assert.equal(Object.hasOwn(config.mcpServers, "tty-oauth"), true);
  assert.equal(Object.hasOwn(config.mcpServers, "tty-header"), true);
});

test("OAuth without dynamic registration asks for client settings, and canceled login preserves existing tokens", async (t) => {
  const p = await project(t);
  const server = await mcpServer({ oauth: true, registration: false }); t.after(() => server.close());
  let asked = 0;
  const ui = { authorize: server.authorize, clientSettings: async () => {
    asked++;
    return { clientId: "registered-client", clientSecret: "SECRET_CLIENT", callbackUrl: "http://127.0.0.1/callback" };
  } };
  const result = await setupServer({ paths: p.paths, name: "private", entry: { url: server.url }, ui });
  assert.equal(asked, 1);
  assert.equal(result.entry.oauth.clientId, "registered-client");
  assert.equal(result.entry.oauth.clientSecret, undefined);
  const store = await credentialStore(p.paths, "private", server.url);
  assert.equal((await store.read()).clientSecret, "SECRET_CLIENT");
  const original = await readFile(store.file, "utf8");
  await assert.rejects(setupServer({ paths: p.paths, name: "private", entry: result.entry, login: true,
    ui: { authorize: async () => { throw new Error("canceled SECRET"); } } }));
  assert.equal(await readFile(store.file, "utf8"), original);
});

test("explicit credentials never fall back to OAuth, and diagnostics and listing omit secrets", async (t) => {
  const p = await project(t);
  const server = await mcpServer({ oauth: true }); t.after(() => server.close());
  let browser = false;
  await assert.rejects(setupServer({ paths: p.paths, name: "bad", entry: { url: server.url, headers: { Authorization: "Bearer SECRET_BAD" } },
    ui: { authorize: () => { browser = true; } } }), (error) => !error.message.includes("SECRET_"));
  assert.equal(browser, false);
  assert.equal(server.registrations.length, 0);
  await p.write({ token: { url: `${server.base}/static`, headers: { Authorization: "Bearer SECRET_WRONG" } } });
  await assert.rejects(p.run("login", "token"), (error) => {
    assert.equal(error.stdout, "");
    assert.ok(!error.stderr.includes("SECRET_"));
    return JSON.parse(error.stderr).error.code === "auth_conflict";
  });
  assert.ok(!(await p.run("list")).stdout.includes("SECRET_"));
});

test("invalid config, unavailable servers, and unsafe credential files fail without partial tool registration", async (t) => {
  const p = await project(t);
  await writeFile(join(p.root, "other"), "{}");
  const store = await credentialStore(p.paths, "linked", "https://example.com/mcp");
  await symlink(join(p.root, "other"), store.file);
  await assert.rejects(store.load(), { code: "unsafe_storage" });
  for (const invalid of [{ nope: {} }, { mcpServers: [] }, { mcpServers: { test: { url: "https://example.com", command: "node" } } },
    { mcpServers: { test: { url: "https://example.com", enabled: false } } }]) {
    await atomicJson(p.paths.config, invalid);
    await assert.rejects(createExtension({ cwd: p.cwd }), { code: "invalid_config" });
  }
  const server = await mcpServer();
  const url = server.url;
  await server.close();
  await p.write({ unavailable: { url, timeout: 1 } });
  await assert.rejects(createExtension({ cwd: p.cwd }), (error) => error.code === "mcp_failed" && error.message.includes("unavailable"));
});
