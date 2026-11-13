# MCP extension

A standalone Pi Durable extension named `mcp`, backed by `@earendil-works/pi-mcp` 1.5.2. Every tool has `callers: ["tools"]` and `replay: "unsafe"`. Enable codemode in conversations that use MCP tools. PID has no dependency on this package and no MCP-specific SDK, CLI, or lifecycle API.

## Installation

Copy this folder into `<workspace>/.pid/extensions/mcp` and install its dependencies there:

```bash
npm --prefix .pid/extensions/mcp ci --omit=dev --ignore-scripts
```

The folder must be a real workspace-local copy. Configuration resolves relative to the installed entry point. A symlink to this source folder would select the source folder's parent workspace instead.

If `.pid/config.json` declares `defaultExtensions`, add `"mcp"` to that existing list. Without an explicit list, PID enables all installed extensions by default. Conversations can add or remove the whole `mcp` extension. There are no per-server extension selections.

## Add and authenticate

Run the installed script from any directory:

```bash
node /path/to/workspace/.pid/extensions/mcp/manage.mjs add linear https://mcp.linear.app/mcp
```

`add` tests the connection, lists tools, and runs browser OAuth if the server requires it. Server names are arbitrary labels, not provider names built into the script. Public servers need no login. A provider without automatic client registration asks for its registered client ID, loopback callback URL, and optional client secret. OAuth requires a terminal. The script opens the browser and also prints the authorization URL. Over SSH, paste the final redirect URL into the hidden prompt if the browser cannot reach the callback. Sign-in expires after five minutes.

The server entry is saved only after successful connection, authentication, and tool discovery. A failed operation can still create an OAuth client at the provider. The plugin does not revoke provider registrations or grants.

For a pre-registered public OAuth client:

```bash
node .pid/extensions/mcp/manage.mjs add slack https://mcp.slack.com/mcp \
  --client-id YOUR_REGISTERED_CLIENT_ID \
  --callback-url http://localhost:3118/callback
```

For an API key or another secret header, pass only the header name. The script requests its value through hidden terminal input and stores it outside the project:

```bash
node .pid/extensions/mcp/manage.mjs add service https://example.com/mcp --header Authorization
```

Enter the complete value, including `Bearer ` when required. Other header names, such as `X-API-Key`, also work. Explicit authentication headers disable managed OAuth. Invalid static credentials fail without switching authentication methods.

For a local stdio server:

```bash
node .pid/extensions/mcp/manage.mjs add local-tools \
  --command /absolute/path/to/server \
  --arg=--workspace --arg=/path/to/workspace
```

Repeat `--arg` for each argument. `--cwd` selects a working directory relative to the workspace. `--env NAME` stores `${NAME}` by reference. The daemon's environment must contain referenced variables too. The plugin does not load shell profiles or `.env` files, install packages, or authenticate arbitrary stdio programs. Commands run without a shell.

## Other commands

```bash
node .pid/extensions/mcp/manage.mjs list
node .pid/extensions/mcp/manage.mjs login linear
node .pid/extensions/mcp/manage.mjs remove linear
pid daemon restart
```

`login` performs browser authorization for an existing HTTP server. A canceled login preserves the current credentials. Normal token refresh does not need `login`.

`remove` deletes the configuration and local credentials, including credentials saved for previous URLs under that exact server name. It is idempotent. It does not revoke authorization at the provider. Existing connections can retain credentials until restart.

Every command supports `--json`, `--workspace <path>`, and generated `--help`. `list` reads configuration without connecting and omits headers, arguments, environment values, and URL query parameters. The source script requires `--workspace` when used outside an installed `.pid/extensions/mcp` folder.

## File configuration

The script is optional. Edit `<workspace>/.pid/mcp.json` directly:

```json
{
  "mcpServers": {
    "linear": { "url": "https://mcp.linear.app/mcp" },
    "local-tools": {
      "command": "/absolute/path/to/server",
      "args": ["--workspace", "/path/to/workspace"]
    }
  }
}
```

An absent file selects no servers. An empty `mcpServers` object is valid. Every configured server loads. Invalid configuration or failed discovery fails that harness's startup with a server-specific error. The daemon never opens a browser.

HTTP entries accept `url`, optional `headers`, `oauth`, `timeout` in seconds, and `description`. Stdio entries accept `command`, `args`, `env`, `cwd`, `timeout`, and `description`. OAuth settings include `clientId`, `clientSecret`, `callbackUrl`, `callbackPort`, `scope`, `clientName`, `clientRegistration` (`auto` or `dcr`), and an explicit trusted `authServerMetadataUrl`. The default request timeout is 30 seconds. `${NAME}` references work in headers, commands, arguments, environment values, cwd, and OAuth client secrets. Missing variables fail explicitly.

Literal secrets in manually edited configuration stay in that file. Use environment references or the script's hidden header input instead. Script-written configuration has mode `0600`.

OAuth state, tokens, client secrets entered during setup, and secret headers entered through the script live at:

```text
${XDG_DATA_HOME:-~/.local/share}/pid-mcp/<canonical-workspace-sha256>/<name>-<endpoint-sha256>.json
```

Directories have mode `0700` and credential files have mode `0600`. Atomic writes and file locks protect updates. Refresh locks coordinate the daemon and management script. Credentials are bound to the exact resolved server URL. Moving the workspace or changing the endpoint requires new authorization. Back up credential storage separately from PID state.

## Runtime and recovery

All configured servers connect and register their tools before Durable opens and resumes work. Names use `mcp__<server>__<tool>` with the client's collision and length handling. Results retain structured data and model-readable text/images. MCP error results, cancellation, progress output, and timeouts use native Durable tool behavior.

Connections persist for the daemon lifetime and reconnect before a later call if disconnected. A failed dispatched call is never automatically repeated. The plugin closes clients and local process groups on normal process signals. Abrupt termination relies on the OS service's process-group cleanup. Stopping a harness does not unload its imported module or close these connections. Restart the daemon to unload the extension and apply configuration, credential-mode, code, or tool-catalog changes.

Streamable HTTP, including loopback URLs, and stdio are supported. Legacy SSE-only endpoints, raw Unix sockets, sampling, elicitation, and MCP tasks are outside this version. No server instructions or extra system prompt sections are injected.

## Validation

From the PID repository:

```bash
npm --prefix extensions/mcp ci --ignore-scripts
npm run test:mcp
```

Tests use local fictional HTTP/OAuth and stdio servers. They cover configuration and credential boundaries, automatic and pre-registered OAuth clients, PKCE, rotating refresh tokens across processes, real terminal login and hidden secret input, real codemode execution and streamed nested activity, and crash recovery without repeating an interrupted external call. They do not authorize real provider accounts.
