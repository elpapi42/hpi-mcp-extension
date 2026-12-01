import { createHash } from "node:crypto";
import { createServer } from "node:http";

export async function mcpServer({ instructions, oauth = false, registration = true, tokenError = false, clientCredentials = false,
  clientId = "fixture-client", clientSecret = "SECRET_CLIENT", tokenLifetime = 3600, tokenRedirect, tokenData, tokenDelay = 0, sessions = false } = {}) {
  const calls = [];
  // With `sessions`, initialize opens a session and every later request must carry it; expireSessions() forgets them all.
  const liveSessions = new Set();
  let sessionCount = 0;
  const requests = [];
  const registrations = [];
  const grants = new Map();
  const tokenRequests = [];
  const rejected = new Set();
  let tokenFailure = tokenError;
  let pendingTokens = 0;
  let maxPendingTokens = 0;
  let issued = 0;
  let refreshed = 0;
  let currentRefresh;
  let base;
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, base);
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = Buffer.concat(chunks).toString();
      const json = (status, value) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(value));
      };
      if (url.pathname.startsWith("/.well-known/oauth-protected-resource")) {
        return json(200, { resource: `${base}/mcp`, authorization_servers: [base], scopes_supported: ["read"] });
      }
      if (url.pathname === "/.well-known/oauth-authorization-server") {
        return json(200, { issuer: base, authorization_endpoint: `${base}/authorize`, token_endpoint: `${base}/token`,
          ...(registration ? { registration_endpoint: `${base}/register` } : {}), response_types_supported: ["code"],
          grant_types_supported: ["authorization_code", "refresh_token"], token_endpoint_auth_methods_supported: ["none", "client_secret_post"],
          code_challenge_methods_supported: ["S256"], authorization_response_iss_parameter_supported: true });
      }
      if (url.pathname === "/register") {
        const metadata = JSON.parse(body);
        registrations.push(metadata);
        return json(201, { ...metadata, client_id: `client-${registrations.length}` });
      }
      if (url.pathname === "/authorize") {
        const code = `code-${grants.size + 1}`;
        grants.set(code, Object.fromEntries(url.searchParams));
        const redirect = new URL(url.searchParams.get("redirect_uri"));
        redirect.searchParams.set("state", url.searchParams.get("state"));
        redirect.searchParams.set("code", code);
        redirect.searchParams.set("iss", base);
        res.writeHead(302, { location: redirect.href });
        return res.end();
      }
      if (url.pathname === "/token") {
        pendingTokens++;
        maxPendingTokens = Math.max(maxPendingTokens, pendingTokens);
        res.once("finish", () => { pendingTokens--; });
        if (tokenDelay) await new Promise((done) => setTimeout(done, tokenDelay));
        const params = new URLSearchParams(body);
        tokenRequests.push({ params: Object.fromEntries(params), authorization: req.headers.authorization });
        if (tokenRedirect) { res.writeHead(307, { location: tokenRedirect }); return res.end(); }
        if (tokenFailure) return json(400, { error: "invalid_grant", error_description: "SECRET_SERVER_BODY_MUST_NOT_PRINT" });
        if (tokenData !== undefined) return json(200, tokenData);
        const machine = params.get("grant_type") === "client_credentials";
        if (machine) {
          if (!clientCredentials) return json(400, { error: "unsupported_grant_type" });
          let id = params.get("client_id");
          let secret = params.get("client_secret");
          if (req.headers.authorization?.startsWith("Basic ")) {
            const [encodedId, encodedSecret] = Buffer.from(req.headers.authorization.slice(6), "base64").toString().split(":");
            const decode = (value) => decodeURIComponent(value.replace(/\+/g, " "));
            id = decode(encodedId); secret = decode(encodedSecret);
          }
          if (id !== clientId || secret !== clientSecret) return json(401, { error: "invalid_client" });
        } else if (params.get("grant_type") === "authorization_code") {
          const grant = grants.get(params.get("code"));
          const challenge = createHash("sha256").update(params.get("code_verifier") ?? "").digest("base64url");
          if (!grant || challenge !== grant.code_challenge || params.get("redirect_uri") !== grant.redirect_uri)
            return json(400, { error: "invalid_grant" });
        } else if (params.get("grant_type") === "refresh_token") {
          if (params.get("refresh_token") !== currentRefresh) return json(400, { error: "invalid_grant" });
          refreshed++;
        } else return json(400, { error: "unsupported_grant_type" });
        issued++;
        currentRefresh = `SECRET_REFRESH_${issued}`;
        return json(200, { access_token: `SECRET_ACCESS_${issued}`, token_type: "Bearer",
          ...(tokenLifetime === null ? {} : { expires_in: tokenLifetime }),
          ...(!machine ? { refresh_token: currentRefresh } : {}), scope: params.get("scope") ?? "read" });
      }
      if (!["/mcp", "/second", "/static", "/broken", "/disconnect"].includes(url.pathname)) return json(404, {});
      if (req.method === "GET") { res.writeHead(405); return res.end(); }
      if (req.method === "DELETE") { res.writeHead(204); return res.end(); }
      const message = JSON.parse(body);
      requests.push({ path: url.pathname, message, authorization: req.headers.authorization });
      if (url.pathname === "/static" && req.headers.authorization !== "Bearer SECRET_API_KEY")
        return json(401, { error: "SECRET_SERVER_BODY_MUST_NOT_PRINT" });
      if (oauth && (req.headers.authorization !== `Bearer SECRET_ACCESS_${issued}` || rejected.has(req.headers.authorization))) {
        res.setHeader("WWW-Authenticate", `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource", scope="read"`);
        return json(401, {});
      }
      if (sessions && message.method === "initialize") {
        res.setHeader("mcp-session-id", `session-${++sessionCount}`);
        liveSessions.add(`session-${sessionCount}`);
      } else if (sessions && !liveSessions.has(req.headers["mcp-session-id"])) return json(404, { error: "Session not found" });
      if (message.id === undefined) { res.writeHead(202); return res.end(); }
      const reply = (result) => json(200, { jsonrpc: "2.0", id: message.id, result });
      if (message.method === "initialize") return reply({ protocolVersion: message.params.protocolVersion,
        capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" }, ...(instructions ? { instructions } : {}) });
      if (message.method === "tools/list") return reply({ tools: [
        { name: "echo", description: "Echo a fictional value", inputSchema: { type: "object", properties: { value: { type: "string" } }, required: ["value"] },
          outputSchema: { type: "object", properties: { value: { type: "string" } }, required: ["value"] } },
        { name: "fail", inputSchema: { type: "object" } },
        { name: "wait", inputSchema: { type: "object" } },
        { name: "text", description: "Return text of a size", inputSchema: { type: "object", properties: { bytes: { type: "number" } }, required: ["bytes"] } },
      ] });
      if (message.method === "tools/call") {
        calls.push(message.params);
        if (url.pathname === "/disconnect") return req.socket.destroy();
        if (message.params.name === "wait") return;
        if (message.params.name === "text") return reply({ content: [{ type: "text", text: "é".repeat(message.params.arguments.bytes / 2) }] });
        if (message.params.name === "fail") return reply({ content: [{ type: "text", text: "A fictional tool failure" }], isError: true });
        if (url.pathname === "/broken") return json(500, { secret: "SECRET_SERVER_BODY_MUST_NOT_PRINT" });
        if (message.params.arguments?.value === "progress") {
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write(`data: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress", params: {
            progressToken: message.params._meta.progressToken, progress: 1, total: 2, message: "Half complete" } })}\n\n`);
          return res.end(`data: ${JSON.stringify({ jsonrpc: "2.0", id: message.id, result: {
            content: [{ type: "text", text: "finished" }], structuredContent: message.params.arguments } })}\n\n`);
        }
        return reply({ content: [{ type: "text", text: JSON.stringify(message.params.arguments) }], structuredContent: message.params.arguments });
      }
      if (message.method === "ping") return reply({});
      return json(400, { error: "unsupported" });
    } catch { res.writeHead(500); res.end(); }
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  base = `http://127.0.0.1:${server.address().port}`;
  return {
    base, url: `${base}/mcp`, calls, requests, registrations, tokenRequests,
    expireSessions() { liveSessions.clear(); },
    get sessions() { return sessionCount; },
    invalidateToken() { rejected.add(`Bearer SECRET_ACCESS_${issued}`); },
    failTokens(value = true) { tokenFailure = value; },
    get refreshed() { return refreshed; },
    get issued() { return issued; },
    get concurrentTokenRequests() { return maxPendingTokens; },
    async authorize(url) {
      const response = await fetch(url);
      if (!response.ok) throw new Error("Fixture browser approval failed");
    },
    async close() { server.closeAllConnections(); await new Promise((done) => server.close(done)); },
  };
}
