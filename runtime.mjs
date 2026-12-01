import { pathToFileURL } from "node:url";
import {
  createMcpToolName, McpClient, McpHttpError, McpSessionExpiredError, mcpNamespace,
  normalizeMcpInputSchema, StdioTransport, StreamableHttpTransport, toLlmContent,
} from "@earendil-works/pi-mcp";
import { createMcpAuthProvider, McpOAuthAuthorizationRequiredError } from "@earendil-works/pi-mcp/oauth";
import { credentialStore, oauthSettings } from "./auth.mjs";
import { createClientCredentialsAuth } from "./client-credentials.mjs";
import { hasAuthorization, locations, McpPluginError, readConfig, resolvedEntry } from "./files.mjs";

/**
 * What a script gets when an MCP call fails, whether the server answered with an error or the call could not be made.
 * Codemode resolves the call with it instead of rejecting, so the script goes on and reads `error`.
 */
export const MCP_ERROR_OUTPUT = {
  type: "object",
  properties: { error: { type: "string", description: "Why the call failed." } },
  required: ["error"],
};

/**
 * The most text one MCP result keeps. A script gets the result as its value, so the limit is far above what a model
 * should read: codemode limits what a script returns to the model. Beyond the limit the text keeps its start and its
 * end, and the middle is replaced by a marker.
 */
export const MCP_OUTPUT_MAX_BYTES = 1024 * 1024;

/**
 * Keep the text of a result within `maxBytes`. Longer text becomes one text block: a warning, then the start and the
 * end, half of the limit each, around `…N chars truncated…`. It cuts only between characters. Images follow the text.
 * Content within the limit is returned as it is.
 */
export function limitContent(content, maxBytes = MCP_OUTPUT_MAX_BYTES) {
  const text = content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= maxBytes) return content;
  // Continuation bytes (10xxxxxx) do not start a character.
  const starts = (index) => index >= bytes.length || (bytes[index] & 0xc0) !== 0x80;
  let headEnd = Math.floor(maxBytes / 2);
  while (headEnd > 0 && !starts(headEnd)) headEnd--;
  let tailStart = bytes.length - (maxBytes - Math.floor(maxBytes / 2));
  while (tailStart < bytes.length && !starts(tailStart)) tailStart++;
  const removed = Array.from(bytes.subarray(headEnd, tailStart).toString("utf8")).length;
  const lines = text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
  const kept = `${bytes.subarray(0, headEnd).toString("utf8")}…${removed} chars truncated…${bytes.subarray(tailStart).toString("utf8")}`;
  return [
    { type: "text", text: `Warning: truncated output (original size: ${bytes.length} bytes, limit: ${maxBytes} bytes)\nTotal output lines: ${lines}\n\n${kept}` },
    ...content.filter((block) => block.type === "image"),
  ];
}

/** A failed call as a result: the reason as text for the model and as `{ error }` for scripts. */
const failedCall = (error) => ({ output: [{ type: "text", text: error }], structuredOutput: { error }, isError: true });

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
    const client = new McpClient({ name: "hpi-mcp", version: "0.1.0",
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
          settings: () => oauthSettings(config, this.privateData), clientName: "Headless Pi MCP",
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

  /**
   * Runs a request on the current client. When the server has forgotten the session (HTTP 404 to a request that carried
   * its session id), MCP requires a new session: the stale client is dropped, a new one initializes, and the request is
   * sent once more. The server refused the first one before running it, so sending it again does not repeat any effect.
   */
  async withSession(signal, request) {
    const client = await this.get();
    signal?.throwIfAborted();
    try {
      return await request(client);
    } catch (error) {
      if (!(error instanceof McpSessionExpiredError) || this.closed) throw error;
      if (this.client === client) this.client = undefined;
      await client.close().catch(() => {});
      const fresh = await this.get();
      signal?.throwIfAborted();
      return request(fresh);
    }
  }

  async tools(signal) { signal?.throwIfAborted(); return this.withSession(signal, (client) => client.listTools({ signal })); }

  async call(name, args, api, context = {}) {
    context.abortSignal?.throwIfAborted();
    // Never retry a dispatched tools/call: a lost reply does not prove that the external effect failed. The one
    // exception is an expired session, which the server rejects before it runs the call (see withSession).
    return this.withSession(context.abortSignal, (client) => client.callTool(name, args, { signal: context.abortSignal,
      onProgress: (progress) => api.output?.(`${progress.message ?? `Progress: ${progress.progress}${progress.total === undefined ? "" : `/${progress.total}`}`}\n`) }));
  }

  async close() {
    this.closed = true;
    await this.client?.close();
    await this.connecting?.catch(() => {});
    await this.auth?.settled();
  }
}

/** The `mcp` prompt section: each server's name, tool prefix, tool count, and description. */
export function serversSection(servers) {
  if (servers.length === 0) return undefined;
  const lines = servers.map((server) =>
    `- \`${server.name}\` (\`${server.prefix}\`, ${server.tools} ${server.tools === 1 ? "tool" : "tools"}): ${server.description}`);
  return [
    "These MCP servers are connected. Their tools are not listed in the codemode section; each tool's name starts with its server's prefix.",
    lines.join("\n"),
    "A tool's full name is its server's prefix followed by the tool's name: `mcp__<server>__<tool>`. For tools not named above, use `searchTools(\"<server> <words>\")`, or filter `ALL_TOOLS` on the server's prefix to list them all. Check a tool's parameters with `describeTool(\"<full name>\")` before calling it.",
  ].join("\n\n");
}

export async function createExtension({ cwd, signals = false }) {
  const paths = await locations(cwd);
  const { mcpServers } = await readConfig(paths.config);
  const connections = [];
  const tools = [];
  const servers = [];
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
        const first = tools.length;
        for (const source of await connection.tools()) {
          const toolName = createMcpToolName(name, source.name, (candidate) => names.has(candidate));
          names.add(toolName);
          // Deferred: the codemode section leaves MCP tools out; scripts still call them and searchTools() finds them.
          tools.push({ name: toolName, description: source.description ?? source.name,
            parameters: normalizeMcpInputSchema(source.inputSchema), callers: ["tools"], replay: "unsafe", deferred: true,
            // A declared result may also be the error object; without a declaration any value goes.
            structuredOutputSchema: source.outputSchema ? { anyOf: [source.outputSchema, MCP_ERROR_OUTPUT] } : {},
            async execute(args, api, context) {
              let result;
              try { result = await connection.call(source.name, args, api, context); }
              catch (error) {
                // Cancellation stays a rejection; a call that could not be made is a failed call the script can read.
                if (context?.abortSignal?.aborted) throw error;
                return failedCall(connectionError(name, error, "Tool call").message);
              }
              const output = limitContent(toLlmContent(result));
              if (result.isError) {
                const text = output.flatMap((item) => (item.type === "text" ? [item.text] : [])).join("\n").trim();
                return { ...failedCall(text || `Tool ${source.name} of server ${name} failed.`), output };
              }
              const structuredOutput = result.structuredContent ?? (source.outputSchema ? undefined :
                output.length === 1 && output[0].type === "text" ? output[0].text : output);
              return { output, ...(structuredOutput !== undefined ? { structuredOutput } : {}), isError: false };
            },
          });
        }
        const info = connection.client?.serverInfo;
        const configured = typeof mcpServers[name].description === "string" ? mcpServers[name].description.trim() : "";
        servers.push({ name, prefix: `${mcpNamespace(name)}__`, tools: tools.length - first,
          description: configured || info?.title || info?.name || name });
      } catch (error) { throw connectionError(name, error, "Tool discovery"); }
    }
  } catch (error) { await close(); throw error; }
  if (signals && connections.length) {
    const shutdown = () => { void close(); };
    process.once("SIGTERM", shutdown);
    process.once("SIGINT", shutdown);
  }
  const section = serversSection(servers);
  return { extension: { name: "mcp", tools, sections: section ? [{ key: "mcp", render: () => section }] : [] }, close };
}
