import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { credentialStore } from "../auth.mjs";
import { atomicJson, locations, readConfig, validateEntry } from "../files.mjs";
import { run, setupServer } from "../manage.mjs";
import { createExtension } from "../runtime.mjs";
import { mcpServer } from "./fixtures/http.mjs";

const execute = promisify(execFile);
const root = fileURLToPath(new URL("../", import.meta.url));
const cli = fileURLToPath(new URL("../manage.mjs", import.meta.url));
const ui = { clientId: async () => "fixture-client", clientSecret: async () => "SECRET_CLIENT",
  authorize: () => assert.fail("Client credentials must not open a browser") };

async function fixture(t, options = {}) {
  const directory = await mkdtemp(join(tmpdir(), "hpi-mcp-client-credentials-"));
  const previous = process.env.XDG_DATA_HOME;
  process.env.XDG_DATA_HOME = join(directory, "private");
  const cwd = join(directory, "workspace"); await mkdir(cwd);
  const paths = await locations(cwd);
  const server = await mcpServer({ oauth: true, clientCredentials: true, ...options });
  t.after(async () => {
    await server.close();
    if (previous === undefined) delete process.env.XDG_DATA_HOME; else process.env.XDG_DATA_HOME = previous;
    await rm(directory, { recursive: true, force: true });
  });
  const entry = { url: server.url, oauth: { grantType: "client_credentials", tokenUrl: `${server.base}/token`, scope: "read" } };
  const save = async () => {
    const result = await setupServer({ paths, name: "machine", entry, login: true, ui });
    await atomicJson(paths.config, { mcpServers: { machine: result.entry } });
    return result;
  };
  return { directory, cwd, paths, server, entry, save };
}

test("generic client-credentials setup requests an app token and privately saves renewable credentials", async (t) => {
  const f = await fixture(t);
  const result = await f.save();
  assert.equal(result.authentication, "client_credentials");
  assert.equal(result.entry.oauth.clientId, "fixture-client");
  assert.equal(result.entry.oauth.clientSecret, undefined);
  const store = await credentialStore(f.paths, "machine", f.server.url);
  const data = await store.read();
  assert.equal(data.clientCredentials.clientSecret, "SECRET_CLIENT");
  assert.equal(data.clientCredentials.accessToken, "SECRET_ACCESS_1");
  assert.ok(data.clientCredentials.renewAt < data.clientCredentials.expiresAt);
  assert.equal((await stat(store.file)).mode & 0o777, 0o600);
  assert.ok(!JSON.stringify(await readConfig(f.paths.config)).includes("SECRET_"));
  const request = f.server.tokenRequests[0];
  assert.equal(request.params.grant_type, "client_credentials");
  assert.equal(request.params.scope, "read");
  assert.match(request.authorization, /^Basic /);
  assert.equal(f.server.registrations.length, 0);
  const runtime = await createExtension({ cwd: f.cwd }); t.after(() => runtime.close());
  assert.equal(f.server.issued, 1);
  assert.deepEqual(runtime.extension.tools[0].callers, ["tools"]);
  await runtime.extension.tools[0].execute({ value: "app-identity" }, {}, {});
  assert.equal(f.server.calls.at(-1).arguments.value, "app-identity");
});

test("login switches the existing entry from static headers to client credentials and reuses its saved settings", async (t) => {
  const f = await fixture(t);
  const store = await credentialStore(f.paths, "machine", f.server.url);
  await store.write({ headers: { Authorization: "Bearer SECRET_OLD" } });
  await atomicJson(f.paths.config, { mcpServers: { machine: { url: f.server.url, headers: { Authorization: "Bearer SECRET_OLD" } } } });
  await run(["--workspace", f.cwd, "--json", "login", "machine", "--grant", "client_credentials",
    "--token-url", `${f.server.base}/token`, "--scope", "read"], { ui });
  const current = (await readConfig(f.paths.config)).mcpServers.machine;
  assert.deepEqual(current.oauth, { grantType: "client_credentials", tokenUrl: `${f.server.base}/token`, scope: "read", clientId: "fixture-client" });
  assert.equal(current.headers?.Authorization, undefined);
  assert.equal((await store.read()).headers, undefined);
  assert.equal((await store.read()).oauth, undefined);
  await run(["--workspace", f.cwd, "--json", "login", "machine"], { ui });
  assert.equal(f.server.issued, 2);
});

test("renewal is serialized across processes, and a rejected access token is replaced once", async (t) => {
  const f = await fixture(t); await f.save();
  const store = await credentialStore(f.paths, "machine", f.server.url);
  const state = await store.read(); state.clientCredentials.renewAt = Date.now() - 1;
  await store.write(state);
  const script = `import {createExtension} from './runtime.mjs';
    const runtime=await createExtension({cwd:process.argv[1]});
    await runtime.extension.tools[0].execute({value:'parallel'}, {}, {});
    await runtime.close();`;
  await Promise.all([1, 2].map(() => execute(process.execPath, ["--input-type=module", "-e", script, f.cwd],
    { cwd: root, env: process.env, timeout: 15000 })));
  assert.equal(f.server.issued, 2);
  assert.equal(f.server.tokenRequests.length, 2);
  const runtime = await createExtension({ cwd: f.cwd }); t.after(() => runtime.close());
  f.server.invalidateToken();
  await runtime.extension.tools[0].execute({ value: "after-revocation" }, {}, {});
  assert.equal(f.server.issued, 3);
  assert.equal(f.server.calls.filter((call) => call.arguments.value === "after-revocation").length, 1);
});

test("management login and daemon renewal share the same issuance lock", async (t) => {
  const f = await fixture(t, { tokenDelay: 80 }); await f.save();
  const store = await credentialStore(f.paths, "machine", f.server.url);
  const state = await store.read(); state.clientCredentials.renewAt = Date.now() - 1;
  await store.write(state);
  const entry = (await readConfig(f.paths.config)).mcpServers.machine;
  const [runtime] = await Promise.all([
    createExtension({ cwd: f.cwd }),
    setupServer({ paths: f.paths, name: "machine", entry, login: true, ui }),
  ]);
  t.after(() => runtime.close());
  assert.equal(f.server.concurrentTokenRequests, 1);
  await runtime.extension.tools[0].execute({ value: "after-concurrent-login" }, {}, {});
});

test("failed renewal blocks dispatch, preserves credentials, and does not expose provider error bodies", async (t) => {
  const f = await fixture(t); await f.save();
  const runtime = await createExtension({ cwd: f.cwd }); t.after(() => runtime.close());
  const store = await credentialStore(f.paths, "machine", f.server.url);
  const data = await store.read(); data.clientCredentials.renewAt = Date.now() - 1; data.clientCredentials.expiresAt = Date.now() - 1;
  await store.write(data);
  const before = await readFile(store.file, "utf8");
  f.server.failTokens();
  const failed = await runtime.extension.tools[0].execute({ value: "never-dispatched" }, {}, {});
  assert.equal(failed.isError, true);
  assert.match(failed.structuredOutput.error, /^Server machine: Client-credentials token request failed/);
  assert.ok(!JSON.stringify(failed).includes("SECRET_"));
  assert.equal(f.server.calls.length, 0);
  assert.equal(await readFile(store.file, "utf8"), before);
  assert.equal(f.server.tokenRequests.length, 2);
});

test("failed mode switches preserve the previous local credentials and configuration", async (t) => {
  const f = await fixture(t);
  const store = await credentialStore(f.paths, "machine", f.server.url);
  await store.write({ headers: { Authorization: "Bearer SECRET_OLD" } });
  await atomicJson(f.paths.config, { mcpServers: { machine: { url: f.server.url } } });
  const before = await readFile(store.file, "utf8");
  const config = await readFile(f.paths.config, "utf8");
  await assert.rejects(run(["--workspace", f.cwd, "login", "machine", "--grant", "client_credentials", "--token-url", `${f.server.base}/token`],
    { ui: { ...ui, clientSecret: async () => "SECRET_WRONG" } }), (error) => error.code === "client_credentials_failed");
  assert.equal(await readFile(store.file, "utf8"), before);
  assert.equal(await readFile(f.paths.config, "utf8"), config);
});

test("token endpoints require HTTPS except on loopback and client credentials are HTTP-only", () => {
  const config = (tokenUrl) => ({ url: "https://example.com/mcp", oauth: { grantType: "client_credentials", tokenUrl } });
  for (const url of ["http://example.com/token", "file:///tmp/token", "https://user:secret@example.com/token", "https://example.com/token#fragment"])
    assert.throws(() => validateEntry("server", config(url)), { code: "invalid_config" });
  assert.equal(validateEntry("server", config("https://example.com/token")), "http");
  assert.throws(() => validateEntry("server", { command: "node", oauth: config("https://example.com/token").oauth }), { code: "invalid_config" });
  assert.throws(() => validateEntry("server", { ...config("https://example.com/token"), oauth: { grantType: "password" } }), { code: "invalid_config" });
});

test("token binding changes require reauthorization and do not send stored client secrets to another issuer", async (t) => {
  const f = await fixture(t); await f.save();
  const entry = (await readConfig(f.paths.config)).mcpServers.machine;
  entry.oauth.tokenUrl = `${f.server.base}/another-token-endpoint`;
  await atomicJson(f.paths.config, { mcpServers: { machine: entry } });
  await assert.rejects(createExtension({ cwd: f.cwd }), (error) => error.code === "authentication_required");
  assert.equal(f.server.tokenRequests.length, 1);
});

test("client_secret_post and form-encoded Basic credentials support arbitrary registered clients", async (t) => {
  const f = await fixture(t, { clientId: "client:with spaces+plus", clientSecret: "SECRET_:&+" });
  f.entry.oauth.clientId = "client:with spaces+plus";
  for (const method of ["client_secret_basic", "client_secret_post"]) {
    f.entry.oauth.tokenAuthMethod = method;
    await setupServer({ paths: f.paths, name: "machine", entry: f.entry, login: true,
      ui: { ...ui, clientSecret: async () => "SECRET_:&+" } });
    const request = f.server.tokenRequests.at(-1);
    if (method === "client_secret_post") {
      assert.equal(request.authorization, undefined);
      assert.equal(request.params.client_secret, "SECRET_:&+");
      assert.equal(request.params.client_id, "client:with spaces+plus");
    } else assert.match(request.authorization, /^Basic /);
  }
});

test("client credentials never follow token endpoint redirects", async (t) => {
  const target = await mcpServer({ clientCredentials: true }); t.after(() => target.close());
  const f = await fixture(t, { tokenRedirect: `${target.base}/token` });
  await assert.rejects(f.save(), (error) => error.code === "client_credentials_failed");
  assert.equal(f.server.tokenRequests.length, 1);
  assert.equal(target.tokenRequests.length, 0);
});

test("invalid or oversized token responses fail without changing the credential store", async (t) => {
  for (const data of [null, { access_token: "SECRET_ACCESS", token_type: "MAC" },
    { access_token: "SECRET_ACCESS", token_type: "Bearer", expires_in: -1 },
    { access_token: "SECRET_ACCESS", token_type: "Bearer", expires_in: "3600" },
    { access_token: "SECRET_" + "a".repeat(1024 * 1024), token_type: "Bearer" }]) {
    const f = await fixture(t, { tokenData: data });
    await assert.rejects(f.save(), (error) => error.code === "client_credentials_failed" && !error.message.includes("SECRET_"));
    const store = await credentialStore(f.paths, "machine", f.server.url);
    assert.equal((await store.read()).clientCredentials, undefined);
  }
});

test("tokens without a supplied expiry renew on rejection and discard an older token's expiry", async (t) => {
  const f = await fixture(t, { tokenLifetime: null }); await f.save();
  const store = await credentialStore(f.paths, "machine", f.server.url);
  const data = await store.read();
  assert.equal(data.clientCredentials.expiresAt, undefined);
  data.clientCredentials.expiresAt = Date.now() - 1;
  data.clientCredentials.renewAt = Date.now() - 1;
  await store.write(data);
  const runtime = await createExtension({ cwd: f.cwd }); t.after(() => runtime.close());
  assert.equal(f.server.issued, 2);
  assert.equal((await store.read()).clientCredentials.expiresAt, undefined);
  assert.equal((await store.read()).clientCredentials.renewAt, undefined);
  f.server.invalidateToken();
  await runtime.extension.tools[0].execute({ value: "no-expiry" }, {}, {});
  assert.equal(f.server.issued, 3);
});

test("real terminal accepts client credentials, hides secrets, and preserves terminal state on cancellation and errors", async (t) => {
  const f = await fixture(t);
  const driver = fileURLToPath(new URL("./fixtures/mcp-terminal.py", import.meta.url));
  for (const mode of ["client_credentials", "client_credentials_cancel", "client_credentials_invalid"]) {
    const result = await execute("python3", [driver, process.execPath, cli, f.cwd, f.server.url, mode],
      { env: process.env, timeout: 15000 });
    assert.equal(JSON.parse(result.stdout).passed, true);
  }
  const config = await readConfig(f.paths.config);
  assert.deepEqual(Object.keys(config.mcpServers), ["tty-client_credentials"]);
  assert.ok(!JSON.stringify(config).includes("SECRET_"));
});
