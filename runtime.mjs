import { pathToFileURL } from "node:url";
import {
  createMcpToolName, limitMcpContent, McpClient, McpHttpError,
  normalizeMcpInputSchema, StdioTransport, StreamableHttpTransport, toLlmContent,
} from "@earendil-works/pi-mcp";
import { createMcpAuthProvider, McpOAuthAuthorizationRequiredError } from "@earendil-works/pi-mcp/oauth";
import { credentialStore, oauthSettings } from "./auth.mjs";
import { createClientCredentialsAuth } from "./client-credentials.mjs";
import { hasAuthorization, locations, McpPluginError, readConfig, resolvedEntry } from "./files.mjs";

export function connectionError(name, error, phase = "Connection") {
  if (error instanceof McpPluginError) return new McpPluginError(error.code, `Server ${name}: ${error.message}`);
  if (error instanceof McpOAuthAuthorizationRequiredError)
    return new McpPluginError("authentication_required", `Server ${name} requires authorization. Run manage.mjs login ${name}, then restart the daemon.`);
  if (error instanceof McpHttpError && [401, 403].includes(error.status))
    return new McpPluginError("authentication_failed", `Server ${name} rejected its credentials. Check its configured headers or authorize again.`);
  const status = error instanceof McpHttpError ? ` (HTTP ${error.status})` : "";
  return new McpPluginError("mcp_failed", `${phase} failed for server ${name}${status}. Check the endpoint, credentials, and server availability.`);
}

export class Connection {
  constructor({ name, kind, config, cwd, store, privateData = {} }) {
    Object.assign(this, { name, kind, config, cwd, store, privateData });
    this.closed = false;
  }

  get staticAuth() {
    return hasAuthorization(this.config.headers) || Object.keys(this.privateData.headers ?? {}).length > 0;
  }

  async get() {
    if (this.closed) throw new McpPluginError("connection_closed", `Server ${this.name} is shutting down.`);
    if (this.client?.connectionState === "connected") return this.client;
    this.connecting ??= this.open().finally(() => { this.connecting = undefined; });
    return this.connecting;
  }

  async open() {
    const { config } = this;
    const client = new McpClient({ name: "pid-mcp", version: "0.1.0",
      requestTimeoutMs: (config.timeout ?? 30) * 1000,
      roots: [{ uri: pathToFileURL(this.cwd).href, name: "workspace" }] });
    this.client = client;
    client.onError(() => {}); // Server stderr and transport bodies can contain credentials.
    client.onClose(() => { if (this.client === client) this.client = undefined; });
    let transport;
    if (this.kind === "stdio") {
      transport = new StdioTransport({ command: config.command, args: config.args, env: config.env,
        cwd: config.cwd, stderr: "pipe" });
    } else {
      if (this.staticAuth && config.oauth)
        throw new McpPluginError("auth_conflict", `Server ${this.name}: remove explicit authentication headers before using OAuth.`);
      const headers = new Headers(config.headers);
      for (const [key, value] of Object.entries(this.privateData.headers ?? {})) headers.set(key, value);
      if (config.oauth?.grantType === "client_credentials") {
        this.auth = createClientCredentialsAuth(config.oauth, this.store);
      } else if (!this.staticAuth) {
        const expected = config.oauth?.clientId;
        const store = { save: (state) => this.store.save(state),
          withRefreshLock: (fn) => this.store.withRefreshLock(fn), load: async () => {
          const state = await this.store.load();
          const changed = this.privateData.configuredClientId !== expected;
          return changed || (expected && state?.clientInformation && state.clientInformation.client_id !== expected) ? undefined : state;
        } };
        this.auth = createMcpAuthProvider({ serverUrl: config.url, store,
          settings: () => oauthSettings(config, this.privateData), clientName: "PID MCP",
          onChallenge: (challenge) => { this.challenge = challenge; } });
      }
      transport = new StreamableHttpTransport({ url: config.url, headers: Object.fromEntries(headers), authProvider: this.auth });
    }
    try {
      await client.connect(transport);
      if (this.closed) { await client.close(); throw new McpPluginError("connection_closed", "MCP connection closed during startup."); }
      return client;
    } catch (error) {
      await client.close().catch(() => {});
      throw error;
    }
  }

  async tools(signal) { signal?.throwIfAborted(); return (await this.get()).listTools({ signal }); }

  async call(name, args, api, context = {}) {
    context.abortSignal?.throwIfAborted();
    const client = await this.get();
    context.abortSignal?.throwIfAborted();
    // Never retry a dispatched tools/call: a lost reply does not prove that the external effect failed.
    return client.callTool(name, args, { signal: context.abortSignal,
      onProgress: (progress) => api.output?.(`${progress.message ?? `Progress: ${progress.progress}${progress.total === undefined ? "" : `/${progress.total}`}`}\n`) });
  }

  async close() {
    this.closed = true;
    await this.client?.close();
    await this.connecting?.catch(() => {});
    await this.auth?.settled();
  }
}

export async function createExtension({ cwd, signals = false }) {
  const paths = await locations(cwd);
  const { mcpServers } = await readConfig(paths.config);
  const connections = [];
  const tools = [];
  const names = new Set();
  const close = async () => { await Promise.allSettled(connections.map((connection) => connection.close())); };
  try {
    for (const name of Object.keys(mcpServers).sort()) {
      try {
        const { kind, config } = resolvedEntry(name, mcpServers[name], paths.cwd);
        const store = kind === "http" ? await credentialStore(paths, name, config.url) : undefined;
        const privateData = store ? await store.read() : {};
        const connection = new Connection({ name, kind, config, cwd: paths.cwd, store, privateData });
        connections.push(connection);
        for (const source of await connection.tools()) {
          const toolName = createMcpToolName(name, source.name, (candidate) => names.has(candidate));
          names.add(toolName);
          tools.push({ name: toolName, description: source.description ?? source.name,
            parameters: normalizeMcpInputSchema(source.inputSchema), callers: ["tools"], replay: "unsafe",
            structuredOutputSchema: source.outputSchema ?? {},
            async execute(args, api, context) {
              let result;
              try { result = await connection.call(source.name, args, api, context); }
              catch (error) { throw connectionError(name, error, "Tool call"); }
              const output = (await limitMcpContent(toLlmContent(result))).content;
              // A structured error value makes codemode resolve the call. MCP isError must reject it instead.
              const structuredOutput = result.isError ? undefined : result.structuredContent ?? (source.outputSchema ? undefined :
                output.length === 1 && output[0].type === "text" ? output[0].text : output);
              return { output, ...(structuredOutput !== undefined ? { structuredOutput } : {}), isError: result.isError === true };
            },
          });
        }
      } catch (error) { throw connectionError(name, error, "Tool discovery"); }
    }
  } catch (error) { await close(); throw error; }
  if (signals && connections.length) {
    const shutdown = () => { void close(); };
    process.once("SIGTERM", shutdown);
    process.once("SIGINT", shutdown);
  }
  return { extension: { name: "mcp", tools }, close };
}
