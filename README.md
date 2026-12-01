# Nest

Nest is a local coding agent built on Pi Durable. The offline demo runs over a private Unix socket with a faux model and its own store. The daemon can run Bash with the current user's permissions in a conversation's checkout; the scripted demo below only writes a fixture log.

## Build a client integration

Start with the [client integration guide](CLIENT-API.md) for socket discovery, project sessions, transcript and live progress, and safe reconnects. Nest has no published client SDK yet; integrations talk to the running daemon without opening a writer. See [Nest vs. Pi: backend SDK comparison](PI-SDK-COMPARISON.md) for the differences between embedding Nest, Pi’s coding-agent SDK, and Pi Durable directly.

## Try it

Use Node 24 or newer on a Unix host. In one terminal, from the repository root:

```sh
npm ci --ignore-scripts
state=$(mktemp -d /tmp/nest-demo.XXXXXX)
printf '%s\n' "$state"
node test/fixtures/offline-daemon.ts "$state"
```

In another terminal, set `state` to the printed directory and submit one prompt:

```sh
curl --unix-socket "$state/nest.sock" -X POST http://localhost/input \
  --data '{"text":"Record one effect.","requestId":"demo-1"}'
```

The request returns `202` and an ID, not the answer. The ID is normally a Durable submission number. When a library operation holds the prompt before admission to Durable, the daemon returns an opaque string instead; `/submissions/:id` accepts either form. The client can leave with work pending. Reuse the same request ID to retry without starting a second turn. Inspect the submission and current view (replace `1` with the returned ID):

```sh
curl --unix-socket "$state/nest.sock" http://localhost/submissions/1
curl --unix-socket "$state/nest.sock" http://localhost/view
```

The faux agent appends one line to `effects.log` and replies `Recorded once.` The view includes current progress and the newest projected transcript entries. This fixture is scripted for one turn; it is not a general chat client. Stop the demo process with `SIGTERM` for a clean shutdown.

## Test client

`src/test-client.ts` talks to an already-running daemon over its Unix socket. It never starts one. To try it without using a real model, run the disposable daemon above and use its temporary state directory in each command.

```sh
# Terminal 1: watch live progress; Ctrl-C only disconnects this client.
node src/test-client.ts --state "$state" watch

# Terminal 2: send a prompt and keep the receipt for reconnecting.
receipt=$(node src/test-client.ts --state "$state" send demo-1 'Record one effect.')
node src/test-client.ts --state "$state" submission "$receipt"
# If you didn't save the receipt, look it up using the request ID:
node src/test-client.ts --state "$state" prompt demo-1
node src/test-client.ts --state "$state" view
```

Use a fresh request ID for a new prompt. Reuse the same ID if you aren’t sure whether a submission reached Nest. Omit `--state` to use the default daemon, or add `--chat <id>` to select a conversation instead of the root. Run `stop` to cancel the selected conversation’s foreground work. The live feed contains replaceable progress frames, not a transcript. After reconnecting, use `view <last-seen-entry>` and, if needed, `history <before-entry>` to read committed entries. This is a test harness for the private socket, not a supported end-user client. See the [local client protocol](CLIENT-API.md) for attaching, paging, and recovering a lost receipt.

To try the Git project workflow, use an existing disposable Git checkout with at least one commit:

```sh
node src/test-client.ts --state "$state" project policy "$checkout"
node src/test-client.ts --state "$state" project new "$checkout" shared-1
node src/test-client.ts --state "$state" project enable-worktrees "$checkout"
node src/test-client.ts --state "$state" project new "$checkout" linked-1
node src/test-client.ts --state "$state" project list "$checkout"
```

The old session keeps its original checkout. The new session gets a linked worktree. A busy project reports the blocking session instead of changing policy. Worktree mode is an opt-in with no switch back yet. Use `project base "$checkout" local main` to set a base, or `project base "$checkout" auto` to restore automatic selection. That affects new worktrees only, not existing sessions or previously pinned requests.

### Load a skill for a follow-up

Embedded clients can explicitly select skills on a submission:

```ts
await nest.branches.submit(
	conversation,
	{
		requestId: "retro-1",
		mode: "followUp",
		text: "Review how this session went.",
		loadSkills: ["retro"],
	},
	context,
);
```

The receiving checkout must have the skill in its `trustedWorkspaces` catalog passed to `openNest` or `startDaemon`. An example catalog entry is `{ name: "retro", description: "Review a coding session", path: "skills/retro/SKILL.md", userOnly: true }`. `userOnly` keeps it out of the model’s catalog and loader; Nest does not use frontmatter to set that policy. For a daemon started with that catalog, the test CLI sends the same selection with `send --skill retro retro-1 'Review how this session went.'`. Repeat `--skill` for multiple skills. Nest treats `/skill:retro` in message text as ordinary text.

### Investigate a conversation with Nest Inspect

Keep using ordinary prompts for recall, such as “What did we decide about worktrees?” To investigate how a conversation ran, start the prompt with `/nest-inspect`:

```sh
node src/test-client.ts send inspect-1 '/nest-inspect Which tools did we retry, and what errors did they return?'
node src/test-client.ts send inspect-2 '/nest-inspect --chat=123 Find the model responses with the lowest cache reuse.'
```

The first command investigates the receiving conversation; the second investigates conversation `123`. Nest loads its built-in [Nest Inspect skill](skills/nest-inspect/SKILL.md) for that turn and lets the model issue read-only SQL over a pinned slice of that conversation’s entries. Nest Inspect requires Node 24.10 or newer. Queries don’t open the live SQLite database or start a turn in the source conversation. Only investigate history you’re willing to send to the active model: excerpts returned by the tool enter the investigating turn and are recorded there.

The daemon also records a local runtime timeline in `runtime.sqlite`. Ask `/nest-inspect How long did my last prompt wait, and did it retry?` to query it. Nest records new events only, with IDs, timestamps, and outcomes—not prompt text or tool output. The timeline is best effort; an unclean exit marker is the time the next daemon noticed the missing clean stop, not the time the previous daemon died.

### Navigate the session tree

Use `--chat <id> tree` to read a session’s branches without selecting one globally. Use `--chat <id> fork <request-id> <start|tip|entry-id>` to fork from the empty start, the tip, or a completed historical turn. If a busy-tip fork queues, run `fork-status <request-id>` or `cancel-fork <request-id>` on the same source conversation. Reuse the same request ID and arguments to retry an operation.

## Embedded use

Code in this repository can import `openNest` from `src/index.ts` to open the backend without a socket. It returns the root conversation ID and the same operations as `startDaemon`, not a raw Durable Harness. Both entry points use one writer lease per state directory; close one before opening the other. See [`test/backend.test.ts`](test/backend.test.ts) for a complete offline example. This is not a published SDK or a stable transport contract.

## ChatGPT subscription sign-in

Use a Nest-owned login rather than copying credentials from Pi. With any writer for the chosen state directory stopped, run:

```sh
node src/cli.ts auth login chatgpt
```

Open the URL printed by the command. Your browser must be able to reach the command's loopback callback at `127.0.0.1:1455`; if the command runs over SSH, forward local port 1455 to `127.0.0.1:1455` on the Nest host. Do not copy the callback URL or any token into chat. The login and refresh tokens stay in Nest's private `chatgpt-auth.json`. Nest does not read Pi's credential store or use `OPENAI_API_KEY` as a fallback.

Start the subscription-backed writer with an explicit model:

```sh
node src/cli.ts serve --provider chatgpt --model gpt-6.2-sol
```

`--state` is optional; both commands default to `${XDG_STATE_HOME:-$HOME/.local/state}/nest`. Put daemon defaults in `${XDG_CONFIG_HOME:-$HOME/.config}/nest/config.json` to run just `node src/cli.ts serve`. New managed worktrees for the default installation go under `${XDG_DATA_HOME:-$HOME/.local/share}/nest/worktrees`.

For a persistent install from a Git clone, see [Deployment](DEPLOYMENT.md). Only the operator or service supervisor starts the daemon.

Embedded callers can pass `provider: "chatgpt"` in place of `models`. When the exact ID is absent from the pinned list, Nest checks [Pi’s public OpenAI catalog](https://pi.dev/api/models/providers/openai) without sending credentials. It caches the validated model definition for startup when Pi is unreachable. It does not import HTTP headers, change the OpenAI endpoint, or choose another model. If an existing root conversation uses a different model, `serve` rejects the mismatch rather than rewriting that conversation. A catalog entry describes the model; it does not grant subscription access.

## Anthropic subscription sign-in

Nest uses the browser login from its pinned Pi AI Anthropic provider. Run the CLI on the machine with the browser, with any writer for that state directory stopped. This example uses a separate installation so it does not change an existing ChatGPT root:

```fish
set -l state "$HOME/.local/state/nest-claude"
node src/cli.ts auth login anthropic --state "$state"
node src/cli.ts serve --state "$state" --provider anthropic --model claude-sonnet-4-6
```

Open the URL printed by `auth login` to complete sign-in. Nest keeps `anthropic-auth.json` in that private state directory, refreshes the credential when needed, and never reads Pi's credentials or falls back to `ANTHROPIC_API_KEY`. The model ID is an example from the pinned catalog, not a guarantee of account access. Use the exact ID your account supports. This is the Pi subscription route, not Claude Platform OAuth or an official third-party login grant; check [Anthropic's credential-use guidance](https://code.claude.com/docs/en/legal-and-compliance#authentication-and-credential-use) and your organization's approval before using a managed account.

## GitHub Copilot subscription sign-in

Nest uses Pi's GitHub device flow, not a loopback callback. With the writer for the chosen state stopped, run this from the Nest checkout:

```fish
set -l state "$HOME/.local/state/nest-copilot"
node src/cli.ts auth login github-copilot --state "$state"
node src/cli.ts serve --state "$state" --provider github-copilot --model gpt-6.1-sol
```

Open the printed verification page and enter the one-time code. By default Nest signs in through `github.com`. For a GitHub Enterprise Cloud account with a dedicated hostname, pass `--enterprise-domain company.ghe.com` to `auth login`. As in Pi, completing sign-in may enable eligible Copilot models on the account. Check your organization's rules before signing in with a managed account.

Replace the example model with an exact ID available to your account in Pi's Copilot model picker. Nest checks the account's last fetched model list at startup and doesn't pick a substitute. It stores the login in private `github-copilot-auth.json` and refreshes its own Copilot tokens; it does not use Pi's credentials or fall back to `COPILOT_GITHUB_TOKEN`.

## Use Claude Code from a Nest branch

Opt in by setting `"claudeCodeModel": "claude-sonnet-4-6"` in the daemon's operator `config.json` (or `claudeCodeModel` in embedded options). Restart the daemon on the machine with the official `claude` installed and its own authorized account or API route. This does not change the active Nest model or move its credentials. The selected Claude Code model is passed to the native client; Nest does not substitute a model.

Open a registered project branch and choose **Run in Claude Code** instead of **Send message**. This option is not available in Home, which does not participate in project checkout claims or settlement. Review the exact draft, selected checkout, model, and bounded recent excerpts. Nest excludes tool output, attachments, and hidden system messages from the excerpt. Claude Code can read or search the checkout and send additional file contents to its model. **Send to Claude Code** takes that branch's place in line; if its history or checkout changes before dispatch, review again. Its answer and reported input, output, cache, and permission-denial counts appear in the same branch. Then send a normal Nest turn or choose Claude Code again. The next Nest turn sees the completed handoff as reference context.

Each Claude Code turn starts fresh with the reviewed excerpts; there is no native resume, full-history synchronization, or automatic fallback. **Stop Claude Code** targets that handoff, not other queued work. If delivery is unknown, Nest checks the receipt without resending; use **Retry same request** or **Cancel this request** to resolve it. If the launcher was lost, verify that Claude Code is no longer using the checkout, then acknowledge the interruption and retry settlement. The native tool list is limited to `Read`, `Grep`, and `Glob`; this is not a sandbox and native hooks, managed permissions, and billing still apply. Use trusted checkouts and an authorized authentication route. Concurrent branches share files unless separately provisioned; Nest applies its checkout-claim policy to each handoff.

## Run a standalone brief in Claude Code

Nest can launch the locally installed, unmodified `claude` on Linux as a separate foreground run. It is not a Nest model provider and never takes over a Nest conversation. Sign in through Claude Code itself or configure an approved API or cloud route there first. Nest does not choose or transfer credentials, and this feature does not grant subscription access. Check [Anthropic's credential-use guidance](https://code.claude.com/docs/en/legal-and-compliance#authentication-and-credential-use) and your organization's policy before using it with a managed account.

From the Nest checkout, pass an explicit Git checkout and Claude model identifier. Claude Code resolves that identifier; prefer a pinned model ID over a moving alias. Put only the context you intend to send in `brief.txt`; Nest does not attach conversation history.

```fish
node src/cli.ts claude run parser-review --cwd /path/to/checkout --model claude-sonnet-4-6 < brief.txt
node src/cli.ts claude status parser-review
```

The first command streams activity notices to stderr and writes a JSON receipt to stdout with the result, observed branch and HEAD, and reported input, cache-read, cache-write, and output counters when available. They are Claude Code's final result counters, not a subscription bill or a cache-miss diagnosis. Missing usage is omitted, not assumed zero. The receipt includes a count of tool permission denials when the native result reports them. A completed answer does not imply every requested action was authorized. The same receipt is available after exit; use the same `--state` for both commands if you override it. IDs are local to that state directory; different IDs can run concurrently. An ID is never replayed once a run was recorded. Use a new ID only when you intend to start new work.

Nest disables slash commands, requests only the built-in `Read`, `Grep`, and `Glob` tools, no ordinary configured MCP servers, and no interactive permission prompts. Tool requests that would need a prompt are denied. This is **not a sandbox**: configured hooks can still run commands, inherited environment can select the billing route, and managed policy can reject the run. Use a trusted checkout. This standalone command does not acquire or honor Nest’s checkout claims; use a separate worktree when it must not share files with other runs. Ctrl-C targets the local Claude process group. The 15-minute timeout starts after Nest reads the brief, not while it waits for stdin to close. A killed launcher leaves an interrupted receipt, not proof its subprocess stopped. Check the checkout before starting again. Native session persistence is disabled for this first slice; no resume, fork, background daemon scheduling, or automatic import into Nest history.

## Bash jobs

A Bash call that finishes within two minutes returns its result to the current turn. Otherwise the same command continues as a job and sends its completion as a follow-up. The follow-up uses the same admission ordering as user prompts, so a job may be complete before the report reaches the conversation. Ordinary Stop kills the foreground command if it hasn't handed off; it leaves handed-off jobs running.

Read handed-off jobs with `GET /jobs` for the root conversation or `GET /chats/:id/jobs` for a project chat. The response maps job IDs to their states, independently of whether the original tool reply reached the model. If the daemon restarts without a result, it reports the job as interrupted and does not reattach to or relaunch Bash; the process may still be running outside Nest.

## Foreground Python (optional)

Install `pydantic-monty==1.7.0` in a dedicated Python environment and pass the absolute path to its interpreter as `montyPython` in `startDaemon` options. Without that option, the `python` tool is not registered. For example, on a host with `uv` and a supported Python version:

```sh
uv venv --python 3.14 "$HOME/.local/share/nest/monty"
monty_python="$HOME/.local/share/nest/monty/bin/python"
uv pip install --python "$monty_python" pydantic-monty==1.7.0
NEST_TEST_MONTY_PYTHON="$monty_python" node --test test/monty.test.ts
```

Python has no host filesystem mounts. Its `bash(command)` binding runs the existing Bash tool in the conversation’s checkout with the daemon user’s permissions and returns `{'ok': ..., 'output': ...}`. That Bash call stays in the foreground even if it exceeds the normal Bash handoff threshold. Stop cancels the script and its running tool call. After a writer crash Nest reports interruption, including which Bash results it saved and which may have taken effect without a saved result; it does not resume or rerun the script. Whole-script handoff is deferred.

## Development checks

Run `npm run check` before sending changes. It runs TypeScript, Cloudflare’s type-aware Oxlint preset, and an Oxfmt formatting check without writing files. Run `npm run lint` for lint alone or `npm run format` to apply formatting.

## Testing

```sh
npm run check
node --test test/*.test.ts
```

The daemon tests use temporary stores and real Unix sockets. They kill the daemon both before and after an unsafe tool's result is saved. Restart either reuses the stored result or reports an interrupted call, without repeating the effect. Two replacement launches race for one writer lock; the winner safely replaces the stale socket, and both clients can read the result. Clients connect to an independently started daemon; they do not launch or supervise it.

The same suite covers shared Git worktree history, reconnect with a pageable gap, steering and Stop, and Bash job discovery and delivery through the socket. The separate [Bash handoff probe](experiments/bash-handoff/README.md) tests the ordering of Stop against a gated storage write. `GET /watch` (or `GET /chats/:id/watch`) streams newline-delimited JSON progress snapshots. Treat `generation.text` as a replacement, not a delta. `latestEntry` is the current transcript tip; use `/view?after=` and `/history?before=` with your last received entry ID to catch up. Disconnecting does not stop a turn. The Monty tests are skipped unless `NEST_TEST_MONTY_PYTHON` points to the optional interpreter.

The branch library tests exercise queued tip, historical, and empty-start forks. The test client also exercises those paths over the private socket. They verify that a queued tip fork commits before the next prompt is placed, and that a process kill before or after the fork commit does not duplicate the child or its session-tree membership on retry. Bash job tests also verify that targeted cancellation leaves a sibling job running and delivers one notice. The merge-back tests verify that Nest summarizes the child at its queued boundary and appends the result to the parent between earlier and later prompts. Summary generation and delivery do not start conversation turns, and a restart does not duplicate the delivery. Merge-back is a library operation; the socket does not expose it. The history and citation test verifies cross-project quotes from compacted history through the library. The existing project creation route provisions a fresh linked worktree when the project has opted into checkout claims. Explicit removal refuses claimed worktrees and local changes, including ignored files, and retains the session’s history. Session settlement is a library operation that drains earlier work across branches before releasing a checkout claim. The restart test verifies that acknowledging a lost Bash process handle and retrying settlement is required before release. The delegation library starts fresh subagent conversations, routes their answers back to the spawning branch, and cancels a selected delegate and its descendants without stopping siblings. The `delegate` tool starts a delegate from a model turn and survives a writer restart without duplicating the spawn. The backend also records best-effort per-turn file changes for registered Git checkouts. Operators can authorize specific checkouts to use a startup snapshot of their root `AGENTS.md` and an enabled skill catalog through `trustedWorkspaces`; Nest does not auto-trust repository instructions. The socket does not expose settlement, delegation control, worktree removal, or citation submission.

The `search_history` and `read_history` tools let a model look up stored user and assistant text across the installation without waking the source. The installed daemon automatically names an untitled session once, after its third successful interactive turn across the tree, using a bounded excerpt and a small model on the root's provider. Use `/auto-name <request-id>` in the test client to refresh the title as the tree grows. Embedded callers with their own `Models` collection can opt into automatic naming with `automaticTitles: true`. `daemon.sessions.setTitle` sets a manual name that takes precedence. `search_sessions` lets the model find sessions by title fragments without starting a turn there. Embedded callers can page usage and diagnostic metadata through `daemon.telemetry` without retrieving transcript text or raw provider diagnostics.

See [DESIGN.md](DESIGN.md) for product decisions and [BACKEND-PLAN.md](BACKEND-PLAN.md) for the library roadmap.
