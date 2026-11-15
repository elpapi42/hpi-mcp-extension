import { createHash } from "node:crypto";
import { join } from "node:path";
import {
  completeMcpSignIn, discoverOAuthServerInfo, listenForLoopbackSignIn,
  McpRefreshLockBusyError, startMcpSignIn, waitForLoopbackSignIn,
} from "@earendil-works/pi-mcp/oauth";
import { atomicJson, McpPluginError, privateDirectory, readPrivate, withLock } from "./files.mjs";

export async function credentialStore(paths, name, serverUrl) {
  const id = createHash("sha256").update(serverUrl).digest("hex");
  await privateDirectory(join(paths.credentials, ".."));
  await privateDirectory(paths.credentials);
  const file = join(paths.credentials, `${name}-${id}.json`);
  const read = async () => {
    const data = await readPrivate(file);
    if (data.serverUrl !== undefined && data.serverUrl !== serverUrl)
      throw new McpPluginError("credential_mismatch", `Credentials for ${name} belong to another endpoint.`);
    return data;
  };
  return {
    file,
    read,
    async write(data) {
      await withLock(file, () => atomicJson(file, { ...data, serverUrl }));
    },
    load: async () => (await read()).oauth,
    async save(oauth) {
      if (oauth.serverUrl !== serverUrl)
        throw new McpPluginError("credential_mismatch", "Refusing to save credentials for another endpoint.");
      await withLock(file, async () => atomicJson(file, { ...await read(), serverUrl, oauth }));
    },
    async withRefreshLock(fn) {
      try { return await withLock(`${file}.refresh`, fn); }
      catch (error) {
        if (error.code === "storage_busy") throw new McpRefreshLockBusyError();
        throw error;
      }
    },
  };
}

export function oauthSettings(config, privateData = {}) {
  const oauth = config.oauth ?? {};
  const sameClient = privateData.configuredClientId === oauth.clientId &&
    (!oauth.clientId || !privateData.oauth?.clientInformation || privateData.oauth.clientInformation.client_id === oauth.clientId);
  return {
    ...oauth,
    clientSecret: oauth.clientSecret ?? (sameClient ? privateData.clientSecret : undefined),
    authServerMetadataUrl: oauth.authServerMetadataUrl ? new URL(oauth.authServerMetadataUrl) : undefined,
  };
}

export function stagingStore(data = {}) {
  let value = structuredClone(data);
  return {
    load: async () => structuredClone(value.oauth),
    save: async (oauth) => { value = { ...value, oauth: structuredClone(oauth) }; },
    read: async () => structuredClone(value),
    write: async (next) => { value = structuredClone(next); },
    withRefreshLock: async (fn) => fn(),
  };
}

export async function signIn({ config, store, privateData, challenge, ui, signal }) {
  let settings = oauthSettings(config, privateData);
  const info = await discoverOAuthServerInfo(config.url, {
    resourceMetadataUrl: challenge?.resourceMetadataUrl,
    authorizationServerMetadataUrl: settings.authServerMetadataUrl,
    signal: AbortSignal.any([signal ?? new AbortController().signal, AbortSignal.timeout(15000)]),
  });
  if (!info.authorizationServerMetadata)
    throw new McpPluginError("oauth_discovery_failed", "The server did not publish usable OAuth metadata. Configure explicit credentials or oauth.authServerMetadataUrl.");
  if (!settings.clientId && !info.authorizationServerMetadata?.registration_endpoint) {
    if (!ui.clientSettings)
      throw new McpPluginError("client_registration_required", "This server requires a registered OAuth client. Configure oauth.clientId and its callback URL.");
    const supplied = await ui.clientSettings(signal);
    if (!supplied.clientId)
      throw new McpPluginError("client_registration_required", "A registered OAuth client ID is required.");
    config.oauth = { ...config.oauth, ...supplied };
    settings = oauthSettings(config, privateData);
  }
  if (settings.clientId && !settings.clientSecret && ui.clientSecret) {
    const secret = await ui.clientSecret(signal);
    if (secret) settings = { ...settings, clientSecret: secret };
  }
  const { callback, redirectUrl } = await listenForLoopbackSignIn({ serverUrl: config.url, settings, store });
  const timeout = AbortSignal.timeout(5 * 60 * 1000);
  const active = AbortSignal.any([timeout, ...(signal ? [signal] : [])]);
  let response;
  try {
    const options = { serverUrl: config.url, settings, store, clientName: "Headless Pi MCP", redirectUrl, challenge, signal: active };
    const started = await startMcpSignIn(options);
    if (started.kind === "redirect") {
      // Install the callback waiter before opening the browser: a fast callback must not be lost.
      response = waitForLoopbackSignIn({ callback, authorization: started, signal: active,
        promptForRedirectUrl: ui.promptForRedirectUrl });
      void response.catch(() => {});
      await ui.authorize(started.authorizationUrl, active);
      await completeMcpSignIn({ ...options, authorization: started, response: await response });
    }
    if (settings.clientSecret) privateData.clientSecret = settings.clientSecret;
    privateData.configuredClientId = config.oauth?.clientId;
    if (config.oauth) delete config.oauth.clientSecret;
  } finally { await callback.close(); await response?.catch(() => {}); }
}
