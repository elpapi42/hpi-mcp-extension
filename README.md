# MCP extension

A standalone Pi Durable extension named `mcp`, backed by `@earendil-works/pi-mcp` 1.5.2. Every tool has `callers: ["tools"]`, `replay: "unsafe"`, and `deferred: true`. Enable codemode in conversations that use MCP tools. Headless Pi has no dependency on this package and no MCP-specific SDK, CLI, or lifecycle API.

## Installation

Copy this folder into `<workspace>/.hpi/extensions/mcp` and install its dependencies there:

```bash
npm --prefix .hpi/extensions/mcp ci --omit=dev --ignore-scripts
```

The folder must be a real workspace-local copy. Configuration resolves relative to the installed entry point. A symlink to this source folder would select the source folder's parent workspace instead.

If `.hpi/config.json` declares `defaultExtensions`, add `"mcp"` to that existing list. Without an explicit list, Headless Pi enables all installed extensions by default. Conversations can add or remove the whole `mcp` extension. There are no per-server extension selections.

## Add and authenticate

Run the installed script from any directory:

```bash
node /path/to/workspace/.hpi/extensions/mcp/manage.mjs add linear https://mcp.linear.app/mcp
```

`add` tests the connection, lists tools, and runs browser OAuth if the server requires it. Server names are arbitrary labels, not provider names built into the script. Public servers need no login. A provider without automatic client registration asks for its registered client ID, loopback callback URL, and optional client secret. OAuth requires a terminal. The script opens the browser and also prints the authorization URL. Over SSH, paste the final redirect URL into the hidden prompt if the browser cannot reach the callback. Sign-in expires after five minutes.

The server entry is saved only after successful connection, authentication, and tool discovery. A failed operation can still create an OAuth client at the provider. The plugin does not revoke provider registrations or grants.

For a pre-registered public OAuth client:

```bash
node .hpi/extensions/mcp/manage.mjs add slack https://mcp.slack.com/mcp \
  --client-id YOUR_REGISTERED_CLIENT_ID \
  --callback-url http://localhost:3118/callback
```

For an API key or another secret header, pass only the header name. The script requests its value through hidden terminal input and stores it outside the project:

```bash
node .hpi/extensions/mcp/manage.mjs add service https://example.com/mcp --header Authorization
```

Enter the complete value, including `Bearer ` when required. Other header names, such as `X-API-Key`, also work. Explicit authentication headers disable managed OAuth. Invalid static credentials fail without switching authentication methods.

### Application credentials

The same CLI supports the OAuth `client_credentials` grant for app and service identities. It works with any compatible token server, without provider-specific scripts. To switch an existing Linear connection to your registered app:

```bash
node .hpi/extensions/mcp/manage.mjs login linear \
  --grant client_credentials \
  --token-url https://api.linear.app/oauth/token \
  --scope read,write,app:mentionable,app:assignable
hpi daemon restart
```

The command asks for the client ID if it is missing and requests the client secret through hidden input. It tests MCP access before replacing the saved authentication. The public configuration holds the client ID, token endpoint, and requested scopes. The client secret and access token stay in private credential storage. An explicit switch with `--grant client_credentials` replaces previous static authentication headers and browser OAuth state after successful setup. A failed or canceled authentication preserves the previous local configuration and credentials.

`add` accepts the same authentication flags:

```bash
node .hpi/extensions/mcp/manage.mjs add service https://example.com/mcp \
  --grant client_credentials --token-url https://auth.example.com/token \
  --scope "read write"
```

The token endpoint belongs to the issuer of your application credentials and can differ from the MCP server. It must use HTTPS, except on loopback. Token requests never follow redirects. The default token authentication is HTTP Basic (`client_secret_basic`). Use `--token-auth-method client_secret_post` if the issuer requires credentials in the form body. Scope strings are sent as supplied because providers use different formats.

The runtime obtains a new token before a request if the current token is near expiry or expired. It also replaces a token rejected with HTTP 401. Renewals are serialized across processes, and failed renewal blocks the MCP request. Tokens without `expires_in` are reused until rejected. No background timer or browser is needed. Renewal does not require a daemon restart. Editing authentication settings or switching modes still requires a restart. Changing the configured client ID, issuer, scopes, or token authentication method requires `login` again unless an explicit client secret is supplied through file configuration.

For Linear, enable client credentials in the app settings and keep scope sets consistent between services using the same app installation. Scope or grant changes can replace other installation credentials. See [Linear's client-credentials documentation](https://linear.app/developers/oauth-2-0-authentication#client-credentials-tokens).

For a local stdio server:

```bash
node .hpi/extensions/mcp/manage.mjs add local-tools \
  --command /absolute/path/to/server \
  --arg=--workspace --arg=/path/to/workspace
```

Repeat `--arg` for each argument. `--cwd` selects a working directory relative to the workspace. `--env NAME` stores `${NAME}` by reference. The daemon's environment must contain referenced variables too. The plugin does not load shell profiles or `.env` files, install packages, or authenticate arbitrary stdio programs. Commands run without a shell.

## Other commands

```bash
node .hpi/extensions/mcp/manage.mjs list
node .hpi/extensions/mcp/manage.mjs login linear
node .hpi/extensions/mcp/manage.mjs remove linear
hpi daemon restart
```

`login` authorizes an existing HTTP server using its configured grant, with browser OAuth as the default. It accepts `--grant`, `--token-url`, `--token-auth-method`, `--client-id`, `--callback-url`, and `--scope`. A canceled login preserves the current credentials. Normal token renewal does not need `login`.

`remove` deletes the configuration and local credentials, including credentials saved for previous URLs under that exact server name. It is idempotent. It does not revoke authorization at the provider. Existing connections can retain credentials until restart.

Every command supports `--json`, `--workspace <path>`, and generated `--help`. `list` reads configuration without connecting and omits headers, arguments, environment values, and URL query parameters. The source script requires `--workspace` when used outside an installed `.hpi/extensions/mcp` folder.

## File configuration

The script is optional. Edit `<workspace>/.hpi/mcp.json` directly:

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

For client credentials, `oauth` instead accepts `grantType: "client_credentials"`, `tokenUrl`, `clientId`, optional `clientSecret`, `scope`, and `tokenAuthMethod`. The daemon can request the first token directly when `clientSecret` is supplied through configuration. Without it, the private credentials saved by `login` must match the configured authentication settings. No browser OAuth callback settings apply to this grant.

Literal secrets in manually edited configuration stay in that file. Use environment references or the script's hidden header input instead. Script-written configuration has mode `0600`.

OAuth state, tokens, client secrets entered during setup, and secret headers entered through the script live at:

```text
${XDG_DATA_HOME:-~/.local/share}/hpi-mcp/<canonical-workspace-sha256>/<name>-<endpoint-sha256>.json
```

Directories have mode `0700` and credential files have mode `0600`. Atomic writes and file locks protect updates. Refresh locks coordinate the daemon and management script. Credentials are bound to the exact resolved server URL. Moving the workspace or changing the endpoint requires new authorization. Back up credential storage separately from Headless Pi state.

## Prompt section and codemode

The extension adds an `mcp` prompt section with one line per server: its name, tool prefix (`mcp__<name>__`, with `-` written as `_`), tool count, and `description`. Without a `description`, the line shows the server's reported title or name. Write descriptions for the model: what the server reaches, as whom, and its main tools. The section ends by saying how a full tool name is built and how to find the tools it does not name.

MCP tools are deferred, so codemode's own section leaves them out and lists only the other tools, such as `read` and `bash`. Scripts still call MCP tools, and `searchTools()`, `describeTool()`, and `ALL_TOOLS` still find them. A search that names the server finds its tools, because the server's name is part of each tool's name.

The extension declares no codemode namespace. Since Pi Durable 1.6.0 a namespace belongs to an extension, one each, and this extension brings the tools of every server. So `describeNamespace("<server>")` returns nothing, a search limited with `{ namespace }` returns nothing, and the instructions a server sends when it connects are not shown to the model. Put what the model needs to know about a server in its `description`.

## Runtime and recovery

All configured servers connect and register their tools before Durable opens and resumes work. Names use `mcp__<server>__<tool>` with the client's collision and length handling. Results retain structured data and model-readable text/images. The text of one result is kept up to 1 MB, for the script that called the tool and for the model alike; longer text keeps its start and its end around a `…N chars truncated…` marker, under a warning line. Codemode has its own, smaller limit for what a script returns to the model. A tool's declared `outputSchema` reaches codemode scripts as the tool's return type, extended with `{ error }`. A failed call, whether an MCP error result or a call that could not be made, resolves with `{ error: "<reason>" }` as its structured output and is marked as an error, so a codemode script goes on and reads `error` instead of ending. Cancellation still rejects. Progress output and timeouts use native Durable tool behavior.

Connections persist for the daemon lifetime and reconnect before a later call if disconnected. A failed dispatched call is never automatically repeated, with one exception: when an HTTP server has forgotten the session (HTTP 404 to a request that carried its session ID, which some servers do after a period without use), the plugin opens a new session and sends the request once more, as MCP requires. The server refused the first request before running it, so nothing is repeated. The plugin closes clients and local process groups on normal process signals. Abrupt termination relies on the OS service's process-group cleanup. Stopping a harness does not unload its imported module or close these connections. Restart the daemon to unload the extension and apply configuration, credential-mode, code, or tool-catalog changes.

Streamable HTTP, including loopback URLs, and stdio are supported. Legacy SSE-only endpoints, raw Unix sockets, sampling, elicitation, and MCP tasks are outside this version. No server instructions or extra system prompt sections are injected.

## Validation

This folder is its own Git repository. From it:

```bash
npm ci --ignore-scripts
npm test
```

Two tests run the extension inside Headless Pi. They take the SDK from the one installed on the machine (`~/.local/lib/node_modules/@elpapi42/headless-pi-sdk`), or from the built SDK package folder that `HPI_SDK` names.

Tests use local fictional HTTP/OAuth and stdio servers. They cover configuration and credential boundaries, automatic and pre-registered OAuth clients, PKCE, rotating refresh tokens and client-credentials renewal across processes, real terminal login and hidden secret input, real codemode execution and streamed nested activity, a new session after the server forgets the old one, and crash recovery without repeating an interrupted external call. They do not authorize real provider accounts.
