import { McpPluginError } from "./files.mjs";

export function clientCredentialsBinding(options) {
  return { clientId: options.clientId, tokenUrl: new URL(options.tokenUrl).href,
    scope: options.scope ?? "", tokenAuthMethod: options.tokenAuthMethod ?? "client_secret_basic" };
}

function matches(saved, binding) {
  return saved && Object.entries(binding).every(([key, value]) => saved[key] === value);
}

async function tokenResponse(response) {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Missing token response");
  const chunks = [];
  let bytes = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > 1024 * 1024) throw new Error("Token response exceeded its limit");
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } finally { await reader.cancel().catch(() => {}); }
}

async function requestToken(profile) {
  const body = new URLSearchParams({ grant_type: "client_credentials" });
  if (profile.scope) body.set("scope", profile.scope);
  const headers = { "Content-Type": "application/x-www-form-urlencoded" };
  if (profile.tokenAuthMethod === "client_secret_post") {
    body.set("client_id", profile.clientId);
    body.set("client_secret", profile.clientSecret);
  } else {
    const encode = (value) => new URLSearchParams({ value }).toString().slice("value=".length);
    headers.Authorization = "Basic " + Buffer.from(`${encode(profile.clientId)}:${encode(profile.clientSecret)}`).toString("base64");
  }
  let status;
  try {
    // Never follow a redirect with client credentials, including a redirect to another HTTPS host.
    const response = await fetch(profile.tokenUrl, { method: "POST", headers, body, redirect: "error", signal: AbortSignal.timeout(15000) });
    status = response.status;
    if (!response.ok) { await response.body?.cancel(); throw new Error("Token request rejected"); }
    const data = await tokenResponse(response);
    if (typeof data.access_token !== "string" || !data.access_token || /\s/.test(data.access_token) ||
      typeof data.token_type !== "string" || data.token_type.toLowerCase() !== "bearer") throw new Error("Invalid bearer token");
    new Headers({ Authorization: `Bearer ${data.access_token}` });
    const now = Date.now();
    const ttl = data.expires_in === undefined ? undefined : data.expires_in * 1000;
    if (data.expires_in !== undefined && (typeof data.expires_in !== "number" || !Number.isFinite(ttl) || ttl <= 0 || !Number.isSafeInteger(Math.floor(now + ttl))))
      throw new Error("Invalid token lifetime");
    return { ...clientCredentialsBinding(profile), clientSecret: profile.clientSecret, accessToken: data.access_token,
      ...(ttl !== undefined ? { expiresAt: now + ttl, renewAt: now + ttl - Math.min(30000, ttl / 10) } : {}) };
  } catch {
    throw new McpPluginError("client_credentials_failed", `Client-credentials token request failed${status === undefined ? "" : ` (HTTP ${status})`}. Check the token endpoint, client credentials, scopes, and enabled grant type.`);
  }
}

export function createClientCredentialsAuth(options, store) {
  const binding = clientCredentialsBinding(options);
  let renewing;
  const profile = (data) => {
    const saved = data.clientCredentials;
    const bound = matches(saved, binding);
    const secret = options.clientSecret ?? (bound ? saved.clientSecret : undefined);
    if (!binding.clientId || typeof secret !== "string" || !secret.trim())
      throw new McpPluginError("authentication_required", "Client credentials are missing or belong to different authentication settings. Run manage.mjs login <server>.");
    const reusable = bound && saved.clientSecret === secret;
    return reusable ? saved : { ...binding, clientSecret: secret };
  };
  const fresh = (value) => typeof value.accessToken === "string" && value.accessToken.length > 0 &&
    (value.renewAt === undefined || (Number.isFinite(value.renewAt) && Date.now() < value.renewAt));
  const renew = (rejectedToken, forced = false) => {
    renewing ??= store.withRefreshLock(async () => {
      const data = await store.read();
      const current = profile(data);
      if (fresh(current) && (!forced || current.accessToken !== rejectedToken)) return current.accessToken;
      const next = await requestToken(current);
      await store.write({ ...data, clientCredentials: next });
      return next.accessToken;
    }).finally(() => { renewing = undefined; });
    return renewing;
  };
  return {
    async token() {
      await renewing;
      const current = profile(await store.read());
      return fresh(current) ? current.accessToken : renew();
    },
    async onUnauthorized(context) {
      if (context.response.status === 403)
        throw new McpPluginError("authentication_required", "The MCP server requires different permissions. Review the configured scopes and authorize again.");
      await renew(context.token, true);
    },
    async settled() { await renewing?.catch(() => {}); },
  };
}
