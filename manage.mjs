#!/usr/bin/env node
import { spawn } from "node:child_process";
import { readdir, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Command, CommanderError } from "commander";
import { input, password } from "@inquirer/prompts";
import { McpOAuthAuthorizationRequiredError } from "@earendil-works/pi-mcp/oauth";
import { credentialStore, signIn, stagingStore } from "./auth.mjs";
import { clientCredentialsBinding } from "./client-credentials.mjs";
import { atomicJson, hasAuthorization, locations, McpPluginError, readConfig, resolvedEntry, validateEntry, validateName, withLock } from "./files.mjs";
import { Connection, connectionError } from "./runtime.mjs";

const installedWorkspace = fileURLToPath(new URL("../../../", import.meta.url));

async function browser(url) {
  const executable = process.platform === "darwin" ? "open" : process.platform === "win32" ? undefined : "xdg-open";
  if (!executable) return;
  await new Promise((done) => {
    const child = spawn(executable, [url], { stdio: "ignore", detached: true });
    child.once("error", done);
    child.once("spawn", () => { child.unref(); done(); });
  });
}

export function terminalUi() {
  const options = (signal) => ({ input: process.stdin, output: process.stderr, signal });
  const requireTerminal = () => {
    if (!process.stdin.isTTY || !process.stderr.isTTY)
      throw new McpPluginError("terminal_required", "Authentication needs a terminal. Run this command interactively.");
  };
  return {
    async authorize(url) {
      requireTerminal();
      process.stderr.write(`Authorize MCP access in your browser:\n${url}\n`);
      await browser(url);
    },
    async promptForRedirectUrl(signal) {
      requireTerminal();
      return password({ message: "If the callback cannot reach this machine, paste the final redirect URL (hidden):" }, options(signal));
    },
    async clientSettings(signal) {
      requireTerminal();
      const clientId = await input({ message: "Registered OAuth client ID:", required: true }, options(signal));
      const callbackUrl = await input({ message: "Registered loopback callback URL:", required: true }, options(signal));
      const clientSecret = await password({ message: "Client secret (leave empty for a public PKCE client):" }, options(signal));
      return { clientId, callbackUrl, ...(clientSecret ? { clientSecret } : {}) };
    },
    async header(name, signal) {
      requireTerminal();
      return password({ message: `Value for ${name} (include Bearer when required):`, mask: "*" }, options(signal));
    },
    async clientId(signal) {
      requireTerminal();
      return input({ message: "OAuth client ID:", required: true }, options(signal));
    },
    async clientSecret(signal, { required = false } = {}) {
      requireTerminal();
      return password({ message: required ? "OAuth client secret:" : "Client secret (leave empty for a public PKCE client):",
        validate: (value) => !required || value.trim().length > 0 || "A client secret is required." }, options(signal));
    },
  };
}

export async function setupServer({ paths, name, entry, login = false, ui = terminalUi(), signal, headers = [] }) {
  const { kind, config } = resolvedEntry(name, entry, paths.cwd);
  const machine = config.oauth?.grantType === "client_credentials";
  if (login && kind !== "http")
    throw new McpPluginError("oauth_http_only", "OAuth login applies only to HTTP MCP servers. Configure credentials for stdio through its environment.");
  if (kind === "stdio" && headers.length)
    throw new McpPluginError("invalid_config", "HTTP headers do not apply to stdio servers.");
  const persistent = kind === "http" ? await credentialStore(paths, name, config.url) : undefined;
  const privateData = persistent ? await persistent.read() : {};
  if (machine && headers.length)
    throw new McpPluginError("auth_conflict", "Client credentials cannot be combined with secret HTTP headers.");
  if (machine) {
    // An explicit managed grant replaces the old local authentication only after setup succeeds.
    delete privateData.headers;
    delete privateData.oauth;
    delete privateData.clientSecret;
    delete privateData.configuredClientId;
  }
  for (const header of headers) {
    if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(header))
      throw new McpPluginError("invalid_header", "Pass only the header name. Its secret value is requested through hidden input.");
    const value = await ui.header(header, signal);
    if (!value) throw new McpPluginError("invalid_header", "Authentication header values cannot be empty.");
    try { new Headers({ [header]: value }); } catch { throw new McpPluginError("invalid_header", "Invalid HTTP header value."); }
    privateData.headers = { ...privateData.headers, [header]: value };
  }
  if (login && !machine && (hasAuthorization(config.headers) || Object.keys(privateData.headers ?? {}).length))
    throw new McpPluginError("auth_conflict", "Remove explicit authentication headers before switching to managed OAuth.");
  const stage = stagingStore(privateData);
  if (!machine && kind === "http" && privateData.configuredClientId !== config.oauth?.clientId) {
    await stage.save({ serverUrl: config.url });
    delete privateData.clientSecret;
  }
  let connection;
  const cancel = () => { void connection?.close().catch(() => {}); };
  signal?.throwIfAborted();
  signal?.addEventListener("abort", cancel, { once: true });
  const connect = () => new Connection({ name, kind, config, cwd: paths.cwd, store: stage, privateData });
  try {
    if (machine) {
      config.oauth.clientId ??= await ui.clientId?.(signal);
      const secret = config.oauth.clientSecret ?? await ui.clientSecret?.(signal, { required: true });
      if (typeof config.oauth.clientId !== "string" || !config.oauth.clientId.trim() || typeof secret !== "string" || !secret.trim())
        throw new McpPluginError("authentication_required", "A client ID and client secret are required for the client_credentials grant.");
      validateEntry(name, config);
      await stage.write({ clientCredentials: { ...clientCredentialsBinding(config.oauth), clientSecret: secret } });
      delete config.oauth.clientSecret;
    } else if (login) {
      // Use a separate grant until authorization succeeds. A canceled login preserves the daemon's live tokens.
      const state = await stage.load();
      if (state) {
        delete state.tokens; delete state.tokensExpireAt; delete state.oauthState; delete state.codeVerifier;
        await stage.save(state);
      }
      await signIn({ config, store: stage, privateData, ui, signal });
    }
    const finish = async () => {
      connection = connect();
      let discovered;
      try { discovered = await connection.tools(signal); }
      catch (error) {
        if (machine || !(error instanceof McpOAuthAuthorizationRequiredError) || connection.staticAuth) throw error;
        const challenge = connection.challenge;
        await connection.close();
        await signIn({ config, store: stage, privateData, challenge, ui, signal });
        connection = connect();
        discovered = await connection.tools(signal);
      }
      await connection.close();
      const oauth = await stage.load();
      if (persistent) {
        if (config.oauth?.clientSecret) privateData.clientSecret = config.oauth.clientSecret;
        const credentials = machine ? { clientCredentials: (await stage.read()).clientCredentials } :
          { ...privateData, ...(oauth ? { oauth } : {}) };
        if (!machine) delete credentials.clientCredentials;
        if (machine) await persistent.write(credentials);
        else await persistent.withRefreshLock(() => persistent.write(credentials));
      }
      const saved = structuredClone(entry);
      if (config.oauth) {
        saved.oauth = { ...config.oauth };
        delete saved.oauth.clientSecret;
      }
      return { entry: saved, tools: discovered.length,
        authentication: machine ? "client_credentials" : connection.staticAuth ? "headers" : oauth?.tokens ? "oauth" : kind === "stdio" ? "environment" : "none" };
    };
    // Setup and runtime renewal share the persistent lock, including the first staged token request.
    return machine ? await persistent.withRefreshLock(finish) : await finish();
  } catch (error) {
    if (signal?.aborted || ["ExitPromptError", "McpSignInCancelledError"].includes(error.name))
      throw new McpPluginError("cancelled", "MCP setup canceled.");
    throw connectionError(name, error, "Setup");
  } finally { signal?.removeEventListener("abort", cancel); await connection?.close().catch(() => {}); }
}

function authenticationOptions(command) {
  return command.option("--grant <type>", "OAuth grant: authorization_code or client_credentials")
    .option("--token-url <url>", "client-credentials token endpoint")
    .option("--token-auth-method <method>", "client_secret_basic (default) or client_secret_post")
    .option("--client-id <id>", "registered OAuth client ID")
    .option("--callback-url <url>", "registered loopback callback URL")
    .option("--scope <scopes>", "OAuth scopes, in the format required by the server");
}

function authenticationEntry(name, entry, options) {
  const next = structuredClone(entry);
  const oldGrant = next.oauth?.grantType ?? "authorization_code";
  if (options.grant !== undefined && options.grant !== oldGrant) next.oauth = { grantType: options.grant };
  for (const [flag, key] of [["grant", "grantType"], ["tokenUrl", "tokenUrl"], ["tokenAuthMethod", "tokenAuthMethod"],
    ["clientId", "clientId"], ["callbackUrl", "callbackUrl"], ["scope", "scope"]]) {
    if (options[flag] !== undefined) (next.oauth ??= {})[key] = options[flag];
  }
  if (next.oauth?.grantType !== "client_credentials" && (options.tokenUrl !== undefined || options.tokenAuthMethod !== undefined))
    throw new McpPluginError("invalid_argument", "--token-url and --token-auth-method require --grant client_credentials.");
  if (next.oauth?.grantType === "client_credentials" && options.grant === "client_credentials" && next.headers)
    next.headers = Object.fromEntries(Object.entries(next.headers).filter(([key]) => key.toLowerCase() !== "authorization"));
  validateEntry(name, next);
  return next;
}

export async function run(argv = process.argv.slice(2), { ui, signal } = {}) {
  const program = new Command().name("mcp").description("Manage this workspace's standalone MCP extension")
    .option("--workspace <path>", "workspace containing .hpi/mcp.json", installedWorkspace)
    .option("--json", "output JSON").exitOverride();
  program.configureOutput({ writeErr: () => {} });
  const output = (data, message) => {
    if (program.opts().json) process.stdout.write(JSON.stringify(data) + "\n");
    else process.stdout.write(message + "\n");
  };
  const paths = () => locations(resolve(program.opts().workspace));
  const collect = (value, previous) => [...previous, value];
  authenticationOptions(program.command("add <name> [url]").description("Connect, authenticate if needed, and save a new server"))
    .option("--command <executable>", "local stdio server executable")
    .option("--arg <value>", "stdio argument (repeatable)", collect, [])
    .option("--env <NAME>", "copy an environment variable into the stdio configuration by reference", collect, [])
    .option("--cwd <path>", "stdio working directory, relative to the workspace")
    .option("--header <name>", "request a secret HTTP header value through hidden input (repeatable)", collect, [])
    .action(async (name, url, options) => {
      validateName(name);
      if (Boolean(url) === Boolean(options.command))
        throw new McpPluginError("invalid_argument", "Supply either a URL or --command <executable>.");
      let entry = url ? { url } : { command: options.command, args: options.arg };
      if (options.cwd) entry.cwd = options.cwd;
      if (options.env.length) {
        if (options.env.some((key) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)))
          throw new McpPluginError("invalid_argument", "--env accepts an environment variable name, without its value.");
        entry.env = Object.fromEntries(options.env.map((key) => [key, "${" + key + "}"]));
      }
      entry = authenticationEntry(name, entry, options);
      validateEntry(name, entry);
      const target = await paths();
      await withLock(target.config, async () => {
        const config = await readConfig(target.config);
        if (Object.hasOwn(config.mcpServers, name))
          throw new McpPluginError("server_exists", `Server ${name} already exists. Edit mcp.json to change it, or use login to authorize again.`);
        const result = await setupServer({ paths: target, name, entry, ui, signal, headers: options.header });
        await atomicJson(target.config, { mcpServers: { ...config.mcpServers, [name]: result.entry } });
        output({ name, tools: result.tools, authentication: result.authentication, restartRequired: true },
          `Added ${name}: ${result.tools} tools, authentication ${result.authentication}. Run hpi daemon restart to apply.`);
      });
    });
  authenticationOptions(program.command("login <name>").description("Authorize an existing HTTP server with browser OAuth or client credentials"))
    .action(async (name, options) => {
      validateName(name);
      const target = await paths();
      await withLock(target.config, async () => {
        const config = await readConfig(target.config);
        if (!Object.hasOwn(config.mcpServers, name)) throw new McpPluginError("server_not_found", `Server ${name} is not configured. Use add first.`);
        const entry = authenticationEntry(name, config.mcpServers[name], options);
        const result = await setupServer({ paths: target, name, entry, login: true, ui, signal });
        await atomicJson(target.config, { mcpServers: { ...config.mcpServers, [name]: result.entry } });
        output({ name, authentication: result.authentication, restartRequired: true }, `Authorized ${name}. Run hpi daemon restart to apply.`);
      });
    });
  program.command("list").description("List configured servers without connecting or showing credentials")
    .action(async () => {
      const target = await paths();
      const config = await readConfig(target.config);
      const items = [];
      for (const [name, entry] of Object.entries(config.mcpServers)) {
        const kind = validateEntry(name, entry);
        const destination = kind === "http" ? (() => { const url = new URL(entry.url); return url.origin + url.pathname; })() : entry.command;
        items.push({ name, transport: kind, endpoint: destination });
      }
      output(items, items.length ? items.map((item) => `${item.name}\t${item.transport}\t${item.endpoint}`).join("\n") : "No MCP servers configured.");
    });
  program.command("remove <name>").description("Remove a server and its saved local credentials")
    .action(async (name) => {
      validateName(name);
      const target = await paths();
      await withLock(target.config, async () => {
        const config = await readConfig(target.config);
        const entries = Object.fromEntries(Object.entries(config.mcpServers).filter(([key]) => key !== name));
        await atomicJson(target.config, { mcpServers: entries });
        const files = await readdir(target.credentials).catch((error) => { if (error.code === "ENOENT") return []; throw error; });
        for (const file of files.filter((file) => file.startsWith(`${name}-`) && /^[a-f0-9]{64}\.json$/.test(file.slice(name.length + 1)))) {
          const full = join(target.credentials, file);
          await withLock(`${full}.refresh`, () => withLock(full, () => rm(full, { force: true })));
        }
        output({ name, removed: true, restartRequired: true }, `Removed ${name} and its local credentials. Run hpi daemon restart to apply. Provider authorization is not revoked.`);
      });
    });
  if (!argv.length) { program.help(); return; }
  await program.parseAsync(argv, { from: "user" });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.once("SIGINT", cancel);
  process.once("SIGTERM", cancel);
  try { await run(undefined, { signal: controller.signal }); }
  catch (error) {
    if (!(error instanceof CommanderError && error.exitCode === 0)) {
      if (error.name === "ExitPromptError") error = new McpPluginError("cancelled", "MCP setup canceled.");
      const known = error instanceof McpPluginError || error instanceof CommanderError;
      const code = known ? error.code : "mcp_failed";
      const message = error instanceof McpPluginError ? error.message : error instanceof CommanderError ?
        "Invalid command. Run manage.mjs --help or manage.mjs <command> --help." : "MCP operation failed. Check the configuration and server availability.";
      if (process.argv.includes("--json")) process.stderr.write(JSON.stringify({ error: { code, message } }) + "\n");
      else process.stderr.write(`${message}\n`);
      process.exitCode = controller.signal.aborted || error.code === "cancelled" ? 130 : 1;
    }
  } finally {
    process.off("SIGINT", cancel);
    process.off("SIGTERM", cancel);
  }
}
