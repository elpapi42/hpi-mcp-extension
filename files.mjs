import { createHash, randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, open, readFile, realpath, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import lockfile from "proper-lockfile";
import { validateMcpServerConfig } from "@earendil-works/pi-mcp";

export class McpPluginError extends Error {
  constructor(code, message, options) {
    super(message, options);
    this.code = code;
  }
}

export function record(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function validateName(name) {
  if (typeof name !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(name))
    throw new McpPluginError("invalid_name", "Server names must contain 1 to 128 letters, digits, underscores, or hyphens.");
}

export function validateEntry(name, entry) {
  validateName(name);
  const result = validateMcpServerConfig(name, entry);
  if (result.kind === "invalid")
    throw new McpPluginError("invalid_config", result.error);
  const allowed = new Set(["type", "url", "command", "args", "env", "cwd", "headers", "oauth", "timeout", "description"]);
  if (Object.keys(entry).some((key) => !allowed.has(key)))
    throw new McpPluginError("invalid_config", `Server ${name} has unsupported settings.`);
  if (entry.url !== undefined && entry.command !== undefined)
    throw new McpPluginError("invalid_config", `Server ${name} must specify either a URL or a command.`);
  if (entry.timeout !== undefined && !Number.isFinite(entry.timeout))
    throw new McpPluginError("invalid_config", `Server ${name} requires a finite timeout.`);
  if (result.kind === "http") {
    const url = new URL(entry.url);
    if (url.username || url.password || url.hash)
      throw new McpPluginError("invalid_config", `Server ${name}: put credentials in headers, and omit URL fragments.`);
    if (entry.args !== undefined || entry.env !== undefined || entry.cwd !== undefined)
      throw new McpPluginError("invalid_config", `Server ${name}: args, env, and cwd apply only to stdio.`);
    if (entry.oauth !== undefined) {
      const machine = entry.oauth.grantType === "client_credentials";
      if (entry.oauth.grantType !== undefined && !["authorization_code", "client_credentials"].includes(entry.oauth.grantType))
        throw new McpPluginError("invalid_config", `Server ${name} has an unsupported OAuth grant type.`);
      const fields = new Set(machine ? ["grantType", "tokenUrl", "tokenAuthMethod", "clientId", "clientSecret", "scope"] :
        ["grantType", "clientId", "clientSecret", "callbackPort", "callbackUrl", "scope", "clientName", "clientRegistration", "authServerMetadataUrl"]);
      if (Object.keys(entry.oauth).some((key) => !fields.has(key)))
        throw new McpPluginError("invalid_config", `Server ${name} has unsupported OAuth settings.`);
      if (hasAuthorization(entry.headers))
        throw new McpPluginError("auth_conflict", `Server ${name}: OAuth and an Authorization header cannot be combined.`);
      if (machine) {
        let token;
        try { token = new URL(entry.oauth.tokenUrl); } catch {}
        if (!token || token.username || token.password || token.hash ||
          !(token.protocol === "https:" || (token.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(token.hostname))))
          throw new McpPluginError("invalid_config", `Server ${name} requires an HTTPS tokenUrl, or HTTP on loopback, without URL credentials or fragments.`);
        if (entry.oauth.clientId !== undefined && !entry.oauth.clientId.trim())
          throw new McpPluginError("invalid_config", `Server ${name} requires a nonempty OAuth client ID.`);
        if (entry.oauth.tokenAuthMethod !== undefined && !["client_secret_basic", "client_secret_post"].includes(entry.oauth.tokenAuthMethod))
          throw new McpPluginError("invalid_config", `Server ${name} has an unsupported token authentication method.`);
      }
    }
    try { new Headers(entry.headers); } catch {
      throw new McpPluginError("invalid_config", `Server ${name} has invalid HTTP headers.`);
    }
  } else if (entry.headers !== undefined || entry.oauth !== undefined) {
    throw new McpPluginError("invalid_config", `Server ${name}: headers and OAuth apply only to HTTP.`);
  }
  return result.kind;
}

export function hasAuthorization(headers = {}) {
  return Object.keys(headers).some((key) => key.toLowerCase() === "authorization");
}

export function expand(value, env = process.env) {
  return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, name) => {
    if (env[name] === undefined)
      throw new McpPluginError("missing_environment", `Required environment variable ${name} is not set for this process.`);
    return env[name];
  });
}

export function resolvedEntry(name, entry, cwd, env) {
  const kind = validateEntry(name, entry);
  const map = (values) => Object.fromEntries(Object.entries(values ?? {}).map(([key, value]) => [key, expand(value, env)]));
  const config = structuredClone(entry);
  if (kind === "stdio") {
    config.command = expand(config.command, env);
    if (config.command.includes("/")) config.command = resolve(cwd, config.command);
    config.args = (config.args ?? []).map((arg) => expand(arg, env));
    config.env = map(config.env);
    config.cwd = resolve(cwd, expand(config.cwd ?? ".", env));
  } else {
    config.url = new URL(config.url).href;
    config.headers = map(config.headers);
    if (config.oauth?.clientSecret !== undefined)
      config.oauth.clientSecret = expand(config.oauth.clientSecret, env);
    validateEntry(name, config);
  }
  return { kind, config };
}

export async function locations(cwd) {
  const workspace = await realpath(cwd);
  const id = createHash("sha256").update(workspace).digest("hex");
  return {
    cwd: workspace,
    config: join(workspace, ".hpi", "mcp.json"),
    credentials: join(process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "hpi-mcp", id),
  };
}

export async function readConfig(file) {
  let data;
  try { data = JSON.parse(await readFile(file, "utf8")); } catch (error) {
    if (error.code === "ENOENT") return { mcpServers: {} };
    throw new McpPluginError("invalid_config", `Cannot read valid MCP configuration at ${file}.`);
  }
  if (!record(data) || !record(data.mcpServers) || Object.keys(data).some((key) => key !== "mcpServers"))
    throw new McpPluginError("invalid_config", `Expected only an mcpServers object in ${file}.`);
  for (const [name, entry] of Object.entries(data.mcpServers)) validateEntry(name, entry);
  return data;
}

export async function privateDirectory(directory) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const info = await lstat(directory);
  if (!info.isDirectory() || (process.getuid && info.uid !== process.getuid()))
    throw new McpPluginError("unsafe_storage", "Credential storage must be an owned directory.");
  await chmod(directory, 0o700);
}

export async function readPrivate(file) {
  try {
    const info = await lstat(file);
    if (!info.isFile() || info.nlink !== 1 || (process.getuid && info.uid !== process.getuid()))
      throw new McpPluginError("unsafe_storage", "Credential storage must be an owned regular file.");
    await chmod(file, 0o600);
    const value = JSON.parse(await readFile(file, "utf8"));
    if (!record(value)) throw new Error();
    return value;
  } catch (error) {
    if (error.code === "ENOENT") return {};
    if (error instanceof McpPluginError) throw error;
    throw new McpPluginError("invalid_credentials", "Cannot read MCP credentials. Repair the private credential file or authorize again.");
  }
}

export async function atomicJson(file, value) {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    const handle = await open(temporary, "wx", 0o600);
    try { await handle.writeFile(JSON.stringify(value, null, 2) + "\n"); await handle.sync(); }
    finally { await handle.close(); }
    await rename(temporary, file);
    const directory = await open(dirname(file), "r");
    try { await directory.sync(); } finally { await directory.close(); }
  } finally { await rm(temporary, { force: true }); }
}

export async function withLock(file, fn) {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  let compromised;
  let release;
  try {
    release = await lockfile.lock(file, {
      realpath: false,
      stale: 60000,
      update: 10000,
      retries: { retries: 30, minTimeout: 100, maxTimeout: 200, randomize: true },
      onCompromised: (error) => { compromised = error; },
    });
  } catch (error) {
    if (error.code === "ELOCKED")
      throw new McpPluginError("storage_busy", "Another MCP operation holds the file lock. Retry shortly.");
    throw new McpPluginError("storage_error", "Cannot lock MCP storage.");
  }
  try {
    const result = await fn();
    if (compromised) throw new McpPluginError("storage_error", "The MCP storage lock was lost. Check the operation before retrying.");
    return result;
  } finally { await release().catch(() => {}); }
}
