# Deploy Nest from a Git checkout

Nest runs in the foreground under a local service supervisor. Clients connect to the existing daemon; they never start, stop, or restart it. Each host has its own state directory and signs in independently. This setup does not sync state or expose the socket over the network.

## Install and verify the checkout

1. Pick the account that will run Nest. Use your own account on a workstation and an unprivileged account with access to the intended repositories on the home lab. On a managed work Mac, confirm that the software and model connection are approved before using work repositories.
2. Clone Nest into a dedicated checkout, separate from any development checkout. Check out the chosen release tag or commit and run `npm ci --ignore-scripts`. Use Node 24 or newer and Git. Run `npm run check` before enabling the service.
3. Record the absolute path to the Node executable and to the checkout’s `src/cli.ts`. The supervisor should call Node directly, not `npm`, a login shell, or a version-manager shim that needs shell initialization. Ensure the service’s `PATH` includes Git, Bash, and any tools Nest should be able to run.
4. Choose an existing working directory for the root conversation. Don’t use the installation checkout unless you want the agent working there. The root conversation’s settings persist, so changing startup options doesn’t move an existing conversation or switch its model.

## State, data, and configuration

Use absolute XDG home paths, or leave the variables unset to use these defaults. Make sure the supervisor sees the same home and XDG environment as the foreground command.

| Location                                             | Contents                                                                                                                          |
| ---------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `${XDG_STATE_HOME:-$HOME/.local/state}/nest`         | Conversation database, writer lease, socket, and private provider credentials. Both `serve` and `auth login` use this by default. |
| `${XDG_DATA_HOME:-$HOME/.local/share}/nest`          | New managed Git worktrees for the default installation. Nest never moves a worktree it has already recorded.                      |
| `${XDG_CONFIG_HOME:-$HOME/.config}/nest/config.json` | Optional daemon defaults: `provider`, `model`, and an absolute `cwd`. Flags override these values. No provider credentials.       |

Use `--state <absolute-path>` on both commands to run a separate installation. Non-default installations keep new managed worktrees under their own state directory. State should be on local storage, outside the clone, owned by the service account with mode `0700`. Keep its path short enough for the Unix socket on that host.

## Connect a provider and run in the foreground

Run the following as the service account. `node_bin`, `repo`, `workdir`, and `model` stand for your selected paths and exact model ID. The CLI supports `chatgpt`, `anthropic`, and `github-copilot` subscription connections. The backend library can accept injected providers separately.

```sh
"$node_bin" "$repo/src/cli.ts" auth login chatgpt
"$node_bin" "$repo/src/cli.ts" serve --provider chatgpt --model "$model" --cwd "$workdir"
```

To keep flags out of the service definition, put those defaults in `config.json`, for example:

```json
{
	"provider": "chatgpt",
	"model": "gpt-6.2-sol",
	"cwd": "/absolute/path/to/workspace"
}
```

With that file in place, the foreground command is `"$node_bin" "$repo/src/cli.ts" serve`.

Sign in with the writer stopped. See the [Anthropic browser flow](README.md#anthropic-subscription-sign-in), the [Copilot device flow](README.md#github-copilot-subscription-sign-in), and the [ChatGPT loopback instructions](README.md#chatgpt-subscription-sign-in). Login is interactive and is not part of the service definition. Never copy tokens or callback URLs into chat, put credentials in the service file, or commit state to Git.

`serve` prints the socket path once it is ready. From another terminal, verify readiness without sending a prompt or printing conversation data:

```sh
state="${XDG_STATE_HOME:-$HOME/.local/state}/nest"
curl --silent --show-error --fail --output /dev/null \
  --unix-socket "$state/nest.sock" http://localhost/view
```

Stop the foreground test with Ctrl-C before starting the service. Only one writer can use a state directory at a time.

## Optional MCP servers

MCP is off unless the operator adds `mcpServers` to the host’s Nest `config.json` (or passes it to embedded `openNest` or `startDaemon`). Each entry uses either `command` for a local stdio subprocess or `url` for a remote Streamable HTTP endpoint. Add this section alongside the existing provider defaults, substituting real absolute paths:

```json
{
	"mcpServers": {
		"web": {
			"command": "/absolute/path/to/node",
			"args": ["/absolute/path/to/web-access/node_modules/pi-web-access/dist/mcp-cli.js"],
			"env": { "PI_CODING_AGENT_DIR": "/absolute/path/to/web-access" },
			"description": "Search the public web and retrieve cited passages",
			"tools": ["web_search", "fetch_content", "get_search_content", "source_check"]
		},
		"docs": {
			"url": "https://docs.example.com/mcp",
			"bearerTokenEnv": "NEST_DOCS_TOKEN",
			"tools": ["search"],
			"toolExposure": { "search": "direct" }
		}
	}
}
```

- Install stdio servers separately on the daemon’s host. For the example, install `pi-web-access@0.47.0` in a dedicated directory and put `web-search.json` there. It owns search routing, fetch settings, and provider credentials; it does not use Pi’s ChatGPT sign-in. `command` runs directly, without a shell. `cwd`, if provided, is absolute and defaults to the installation state directory, not a conversation’s checkout. Use `env` for non-secret child settings and `inheritEnv` to pass named variables from the daemon environment beyond the SDK’s standard environment (such as `HOME` and `PATH`). This is **not** a sandbox: a subprocess runs as the service account.
- HTTP uses HTTPS, with plain HTTP allowed only on `127.0.0.1` for local services and tests. Supply any `bearerTokenEnv` through the daemon’s private environment, not as a literal in `config.json`. Nest rejects redirects and URL credentials, query strings, and fragments. Use `oauth` instead of `bearerTokenEnv` for browser sign-in (below). Legacy SSE endpoints are not supported.
- Server names are lowercase, start with a letter, and use up to ten characters (letters, digits, or single separating hyphens). `tools` is an optional exact allowlist of original tool names. Start with the smallest set you need; omitting it exposes every discovered tool from that server. The default is `"exposure": "codemode"`: tools are available to scripts, not separately declared to the model. Set `"exposure": "direct"` to declare tools up front, or `"exposure": "deferred"` to let the model load matching schemas with `tool_search`. Use `toolExposure` with exact original names to override individual tools. All three modes remain callable from scripts. `tool_search` does not surface code-mode-only tools. Once loaded, a deferred tool stays available on that branch while the operator still exposes it. Names are `mcp__<server>__<tool>` with hyphens replaced by underscores. `enabled: false` skips a server. Only use servers you trust with the tool arguments and permissions you grant them. Calls can have side effects, and results can become part of conversation history. Nest does not automatically retry an ambiguous tool call.
- Nest reads only its operator configuration, not Pi’s `mcp.json` or files from a checkout. Restart Nest to change configuration, refresh tool lists, or rediscover a server that failed on startup. Handshake and discovery share a five-second deadline; a failed server is reported by name without preventing other servers from starting. `timeout` sets the per-call deadline in seconds (1–300, default 60). HTTP bodies, including error bodies and event streams, are capped at 2 MiB before parsing; HTTP event streams are not automatically resumed. A timeout stops Nest from waiting but cannot undo a server-side action. Direct tool calls return bounded text; MCP resources, prompts, and non-text results are not exposed in this slice.

When at least one MCP tool is available, Nest adds Pi Durable’s JavaScript `codemode` tool. `description` is an optional operator-written summary of the server for discovery. Scripts can use `ALL_TOOLS`, `searchTools`, `describeTool`, and `describeNamespace`. For example, with the `web` server above:

```js
const found = await searchTools("web search", { namespace: "mcp__web" });
const result = await tools.mcp__web__web_search({ query: "Pi Durable documentation" });
return {
	tools: found.map(({ name }) => name),
	isError: result.isError,
	text: result.content[0]?.text.slice(0, 1500),
};
```

Scripts get bounded text in `content` and `structuredContent` when present and small enough. Check `truncated` before treating the text as complete and `structuredContentOmitted` to distinguish oversized structured data from absent data. A server-reported `isError` is inspectable; a failed or interrupted invocation without a result rejects. Scripts have a 120-second host limit; Pi’s first-line `@options` can request a shorter `timeout_ms`. The sandbox has no filesystem or network APIs, and its tool bindings reach only the configured MCP catalog (not Bash or provider models). Each call is a nested Durable task. Interrupted scripts do not resume across a daemon restart; already-sent requests may still have taken effect. The separate Python prototype is unchanged.

### Sign in to an OAuth MCP server

Configure the exact MCP URL and issuer the service documents. For example:

```json
{
	"mcpServers": {
		"docs": {
			"url": "https://docs.example.com/mcp",
			"oauth": { "issuer": "https://login.example.com", "scope": "documents:read" },
			"tools": ["search"],
			"exposure": "deferred"
		}
	}
}
```

Stop the daemon, then run `node src/cli.ts mcp login docs` as the service account, with the same `--state <dir>` if you use a custom state directory. Open the printed URL in a browser on the machine running the command. Nest accepts one state-checked callback on `127.0.0.1` and exchanges the code with PKCE. Restart the daemon afterward. To remove the saved account, stop the daemon and run `node src/cli.ts mcp logout docs`; this removes local credentials but does not revoke the remote grant.

The issuer must expose OAuth or OpenID discovery metadata that advertises `S256` PKCE. Copy the issuer identifier exactly, including any trailing slash. Its authorization, token, and registration endpoints must share its origin. Without `clientId`, Nest uses public dynamic registration and an ephemeral callback port. If the server requires a pre-registered client, set `clientId` and register `http://127.0.0.1:1456/callback`, or set `callbackPort` to the port you registered. Supply any `clientSecretEnv` both when signing in and when running the daemon. Scope is optional and operator-configured. Nest does not follow sign-in instructions advertised by the MCP endpoint itself.

Only this installation stores the account (owner-only file under its state directory). A configured change to the resource URL, issuer, client ID, or scope requires fresh sign-in. The daemon refreshes when it can, but never opens a browser or asks the model for credentials. A rejected tool request is not retried; another call can use a refreshed credential. If sign-in expires and cannot refresh, sign in again from the CLI.

## Optional cache warming

Leaving `cacheWarming` absent or empty disables warming. OpenAI, including the `chatgpt` CLI route, cannot opt in. With an embedded `startDaemon` or `openNest` that supplies its own Pi AI `models`, pass the operator's settings as `cacheWarming`; this is also the shape of the optional `config.json` field:

```json
{
	"cacheWarming": {
		"anthropic": { "ttlSeconds": 300 },
		"github-copilot": { "ttlSeconds": 300 }
	}
}
```

Only add the provider you intend to enable. `ttlSeconds` (30–1800) is the assumed lifetime, not the refresh interval. Nest caps it at the shortest cache tier in the original request; a lifetime of 300 seconds schedules at 270 seconds. Refresh attempts stop 30 minutes after the original request. The standalone CLI rejects nonempty warming settings. Warming remains opt-in for an embedded Anthropic API-key or Copilot provider; adding a CLI login does not enable it. Use an embedding that supplies `models` and `cacheWarming`; these settings do not provide credentials or change foreground model options.

Anthropic requires a direct API key and stateless Messages requests (model compatibility `supportsMessageThreads: false` for the pinned Pi adapter). Copilot requires Claude on its Messages API and an exchanged bearer with a recognizable expiry. The captured credential is kept in memory just for the bounded replay window; warming does not renew it. Neither route falls back to an uncapped prompt. Treat both as unverified on your work accounts until the organization authorizes a live check.

## Register the local service

The operator or the setup agent on each host creates the definition locally. Use the exact executable and argument list tested above, with the account, paths, and environment specific to that host. Run under the account that owns the state directory, never as root. Keep the service’s logs private.

- **Linux workstation:** Create a systemd user unit named `nest.service` under `~/.config/systemd/user/`. Set `ExecStart` to the foreground command, `WorkingDirectory` to the intended directory, `Restart=on-failure`, and a short `RestartSec` delay. Install it under `default.target`. Use `systemctl --user daemon-reload` and `systemctl --user enable --now nest.service`. Inspect with `systemctl --user status nest.service` and `journalctl --user -u nest.service`. It normally runs with the user session; enable lingering only if it should also run without a login.
- **Linux home lab:** For unattended boot, use a system unit under `multi-user.target` with `User=` set to the unprivileged service account, or use the user-unit approach with lingering enabled for that account. With a system unit, use `systemctl` and `journalctl` without `--user`. Verify the service works after a reboot without logging in as its user.
- **macOS workstation:** Put a per-user `LaunchAgent` plist such as `~/Library/LaunchAgents/com.nest.agent.plist` in the service account’s home. Use `Label` matching the filename stem, `ProgramArguments` with Node and each argument as a separate item, `WorkingDirectory`, and `RunAtLoad`. Use `KeepAlive` with `SuccessfulExit` set to false and explicit private stdout and stderr log paths. The log directory must exist. Validate the plist with `plutil -lint`, load it with `launchctl bootstrap gui/$(id -u) <absolute-plist-path>`, and inspect with `launchctl print gui/$(id -u)/com.nest.agent`. This runs during the user’s login session, not before login or while the Mac is asleep.

After enabling the service, repeat the socket check. Restart it through the supervisor and check the socket again. Verify that it comes back at the intended boot or login boundary without opening the editor or a client. If it fails, inspect the logs before reinstalling or changing the model.

## Upgrade

Stop the service, check out the next selected commit or tag in the service checkout, run `npm ci --ignore-scripts` and `npm run check`, then start the service and verify the socket. Keep the state directory outside the checkout. Back it up while the writer is stopped before upgrading; a code rollback alone may not reverse a future storage migration.
