# Nest client integration guide

Editor and other local clients use **HTTP over a Unix socket**. There is no published client SDK yet; this guide is the reference for implementing a client against the current Nest checkout. Pin the client and daemon to compatible revisions. The in-repository [`openNest`](src/index.ts) API opens a writer and is for embedding, not for attaching to a daemon.

## Connect

Use `<state-directory>/nest.sock`. For the default installation that is `$XDG_STATE_HOME/nest/nest.sock` if `XDG_STATE_HOME` is absolute, or `$HOME/.local/state/nest/nest.sock` otherwise. Allow a socket override for separate installations. `http://localhost` in examples is the HTTP host on the socket, not a TCP endpoint.

A client only connects. If the socket is absent or unreachable, show that Nest is unavailable and offer to retry the connection. Do not start, stop, or restart the daemon, remove the socket, or read its SQLite stores or credential files. See [Deployment](DEPLOYMENT.md) for operator setup.

### Try it without a provider account

From the repository root, after `npm ci --ignore-scripts`, start a disposable scripted daemon in one terminal:

```sh
state=$(mktemp -d /tmp/nest-client.XXXXXX)
node test/fixtures/offline-daemon.ts "$state"
```

In a second terminal, set `socket` to the absolute socket path printed by the fixture:

```sh
curl --unix-socket "$socket" http://localhost/view
curl --unix-socket "$socket" -H 'Content-Type: application/json' \
  --data '{"requestId":"editor-42","text":"Record one effect."}' http://localhost/input
curl --unix-socket "$socket" 'http://localhost/prompt?requestId=editor-42'
curl -N --unix-socket "$socket" http://localhost/watch
```

The send returns `202` with a receipt, not the answer. Repeat the lookup until it reports `answered`, then read `/view` again to see `Recorded once.` Ctrl-C on `curl` only disconnects the watcher. Stop the **fixture** with `SIGTERM` and remove its temporary directory when finished. The fixture scripts one turn; it is not a general chat model. For a Node transport example, see the `exchange` function in [`src/test-client.ts`](src/test-client.ts), which uses `node:http` with `socketPath`.

## Integration flow

1. **Pick a conversation explicitly.** In an editor, list sessions using `GET /project/chats?checkout=<absolute-git-checkout>` and let the user select or create one. The response includes each session's actual checkout, which may differ from the editor's original checkout. Store the selected conversation ID in the client; the daemon has no global selection. Prefix the conversation routes below with `/chats/<id>`; unprefixed routes select the installation root.
2. **Attach and observe.** Read `/view` for the newest transcript window and progress, then open `/watch`. The first watch frame is a fresh snapshot, not a replay. If its tip differs from the last entry you read, fetch the missing committed entries. Replace progress with each frame; never append partial generation text to the committed transcript. Frames may be coalesced. In particular, use the actual committed entries and receipt state to determine what happened, not a transition you expected to see on the stream.
3. **Send and remember.** Persist a fresh request ID, destination, operation (`input` or `steer`), and payload before sending. On `202` save the receipt. Stay on the same request while tracking it. A different draft or intentionally repeated prompt needs a new ID.
4. **Recover after disconnect.** Reopen the watch, catch up from the last saved entry, and look up each unresolved prompt by request ID. If lookup returns 404 on the correct conversation and delivery is uncertain, resend the original operation and payload with the same ID. The first send may still finish admitting; resending with the same ID does not start another prompt. An `answered` receipt can precede its completed-turn boundary. Do not automatically retry a `failed` or `stopped` prompt with a new ID: committed messages and tool effects are not rolled back.

## Installation and session index

`GET /identity` returns `{ identity }`, an opaque installation ID that survives daemon restarts. Clients that must stay bound to a specific installation, including the web bridge for both local and forwarded sockets, should prefix subsequent routes with `/installations/<identity>` (for example, `/installations/<identity>/chats/1/input`). The daemon rejects a different identity before dispatch. An older daemon that does not support the prefix cannot execute the request. The ID is not authentication: the operator must already trust the socket and its transport.

`GET /sessions` returns `{ now, sessions }` for every registered session on this installation. Each entry has `id` (root), `members` (root, branches, and delegates), optional `title`, `project` (canonical Git common directory), `checkout`, `activity` (`idle`, `working`, or `waiting`), `settled`, and optional successful `completion: { entry, at }`. Times use the server's Unix milliseconds. The list includes sessions with missing workspaces and does not load transcripts or wake sessions. Activity is aggregated across members and is a presentation snapshot, not a workspace claim or delivery receipt. Settled records are set at successful settlement and cleared by new prompt placement; pre-index settlement history alone cannot establish current settlement.

## Claude Code handoff

When the daemon operator sets `claudeCodeModel`, `GET /chats/:id/claude-code?capability=1` returns the configured `model` for branches in a registered project checkout. Preview and admission are unavailable in Home. `GET /chats/:id/claude-code` returns `checkout`, `model`, `history`, an `approval` fingerprint and, when pending, `active` (the first outstanding request ID). Review the draft and excerpts before sending. `POST /chats/:id/claude-code?requestId=<id>` accepts `{model, approval, text}` (text at most 6,000 characters) and places it in branch order. Reuse an ID only with the original body. Recover using `GET` with that ID; it never relaunches the process. A history change before dispatch yields `failed` with `stale-handoff` and sends nothing. `POST` with the same ID and `stop=1` stops only that handoff. If the ID has no receipt yet, this records cancellation so a delayed POST cannot place it. A lost launcher returns `interrupted` with `reason: "lost-launcher"`; the preview exposes the first such unacknowledged ID as `interrupted`. `POST` with that ID and `acknowledge=1` records `acknowledged: true`; it does not stop a process. Once earlier work drains successfully, settlement returns `claude-interrupted` with `branch` and `handoff` until the operator acknowledges the exact lost run and retries the original settlement ID. A failed earlier turn still cancels the cutoff without releasing the claim. Receipt recovery, Stop, and acknowledgment remain available after disabling handoffs. An `entry`, when returned, points to the Claude Code outcome in `view` and `history`; it is not a native Nest model turn.

## Conversation routes

| Method and path                           | Success                                 | Use                                                                                                                 |
| ----------------------------------------- | --------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `GET /view`                               | `200` JSON                              | Newest window and current progress. Add `?after=<entry-id>` for catch-up.                                           |
| `GET /history`                            | `200` JSON                              | Up to 50 entries, newest first. Add `?before=<entry-id>` for older history.                                         |
| `GET /watch`                              | `200` NDJSON                            | One replaceable progress snapshot per line. Closing it does not stop work.                                          |
| `POST /input`                             | `202 { id }`                            | Submit a follow-up.                                                                                                 |
| `POST /steer`                             | `202 { id }`                            | Submit a steer; it applies at a tool-round boundary when a turn is active.                                          |
| `POST /stop`                              | `200 { status: "stopped" }`             | Stop the selected conversation's foreground work and withdraw queued prompts. Does not cancel handed-off Bash jobs. |
| `GET /prompt?requestId=<id>`              | `200` JSON                              | Recover receipt and state on this conversation.                                                                     |
| `GET /tree`                               | `200` JSON                              | Find session root and branches from a selected conversation.                                                        |
| `POST /fork?requestId=<id>&point=<point>` | `200` result or `202` queued            | `point` is `start`, `tip`, or an entry ID from a completed turn.                                                    |
| `GET /fork?requestId=<id>`                | `200` JSON                              | Read the outcome of a fork request on the source conversation.                                                      |
| `POST /cancel-fork?requestId=<id>`        | `200` JSON                              | Cancel a queued fork request on the source conversation.                                                            |
| `GET /jobs`                               | `200 { jobs }`                          | Map of handed-off Bash job IDs to states.                                                                           |
| `GET /model`                              | `200 { model }`                         | Selected conversation's current model reference, or `null`.                                                         |
| `POST /compaction?requestId=<id>`         | `202` pending or `200` terminal         | Request manual compaction without sending a prompt.                                                                 |
| `GET /compaction?requestId=<id>`          | `200` JSON                              | Recover a manual compaction receipt.                                                                                |
| `POST /cancel-compaction?requestId=<id>`  | `200` JSON                              | Cancel before handoff to Durable.                                                                                   |
| `GET /delegate-cancellation`              | `200` JSON                              | Read the selected delegate's cancellation state.                                                                    |
| `POST /delegate-cancellation`             | `202` draining or `200` recorded result | Cancel this delegate and the delegates it spawned, not siblings.                                                    |

Use `GET /submissions/<receipt>` **without** a conversation prefix if you already have a receipt and need its underlying submission status. For UI flow, prefer `/prompt` so held and admitted prompts share one set of states.

### Conversation loops

| Method and path   | Use                                                                             |
| ----------------- | ------------------------------------------------------------------------------- |
| `GET /loop`       | Read the selected branch's loop; no model call.                                 |
| `POST /loop`      | Set or replace it with `{ revision, intervalMs, instruction }`.                 |
| `POST /stop-loop` | Stop future iterations with `{ revision }`; leave an already placed turn alone. |

Use the revision from `GET /loop` for a change. A stale update returns `409 loop_changed`: read current state and do not silently replay an old edit. The response is `200` with `revision` and `status` (`off`, `waiting`, `running`, or `paused`). When configured, it includes `instruction`, `intervalMs`, `nextAt`, `expiresAt`, and optional `submissionId`, `last`, and pause `reason`. `nextAt` is the scheduled occurrence time, not a guarantee of a start; it can be overdue when the branch is busy. While an iteration is running, it identifies that iteration's scheduled time. `last` links the previous recorded outcome to its entry and answer when available. Times are Unix milliseconds.

The test client supports `/loop 5m 'Check local progress'`, `/loop status`, and `/loop stop`; use `--chat` to select a branch. Fixed intervals are 10 seconds through one day, and schedules expire seven days after setup. Starting or replacing a schedule does not immediately run it. A paused loop can be set again explicitly or cleared. A scheduled input is `kind: "nest.loop-input"` and carries `loop: { revision, scheduledAt }`; render it as a scheduled prompt, not as a message newly sent by the user.

Forks do not inherit a schedule. Different branches can run independently but use the same session checkout. Foreground `/stop` pauses the selected loop; project settlement pauses every loop in that session. A loop never acquires or retakes a checkout claim. Creation outside an ordinary registered branch, during settlement, or without an available checkout and any required claim returns `409 loop_unavailable`.

### Branch goals

`GET /goal` reads the selected branch's goal. `POST /goal` takes `{ action, revision }`, where `action` is `set`, `pause`, `resume`, or `clear`. Only `set` takes an `objective` (1–4,096 characters after trimming) and optional `maxTurns` (1–100, default 10). Setting a new objective replaces the old one. In the test client, use `/goal 'Verify the build'`, `/goal`, `/goal pause`, `/goal resume`, and `/goal clear`. Pass `--max-turns` when setting a budget different from the default.

The response includes `revision` and `status`: `off`, `active`, `waiting`, `paused`, `blocked`, `complete`, or `budget-limited`. A saved goal also includes `objective`, `maxTurns`, and `turns` (automatic turns admitted; not model calls or tokens), and may include `submissionId` for its last unreconciled occurrence. `waiting` has `work: { kind: "bash" | "delegate", id }`; `paused` and `blocked` have a `reason`; `complete` has `evidence`. Resume consumes the remaining budget; use `set` for a new budget. Status does not generate work itself. Automatic admissions, progress changes, and a worker failure also advance the revision. A stale revision returns `409 goal_changed`; an ineligible branch, checkout, or transition returns `409 goal_unavailable`. Don't silently replay a stale mutation.

An automatic turn is `kind: "nest.goal-input"` with `goal: { revision, turn }`. Render it as a goal continuation, not a user message. Goal pause and clear do not interrupt a placed turn; Stop does. Settlement pauses all goals across the session. No automatic turn acquires a claim, and a fork never copies the goal.

### Withdraw a queued prompt

`POST /withdraw-prompt?requestId=<id>` withdraws one prompt on the selected conversation, whether Nest is holding it or Durable has queued it. It takes no body. It does not stop the active turn or other queued prompts. Use the original prompt request ID, not the numeric submission ID or held receipt. An unknown ID returns 404. IDs starting with `nest.` belong to Nest's own briefs and reports: clients cannot submit or withdraw them.

If withdrawal wins, the ordinary prompt receipt reports `state: "stopped"` without a placed `entry`. The reason is `requested` for a Nest-held prompt and `aborted` for a Durable submission. If placement wins and the prompt is still running, the route returns its receipt with `409 prompt_already_placed`; if it has already settled, the route returns that recorded receipt. Retry withdrawal or read `/prompt` after disconnect. Re-sending the original prompt ID will not place the withdrawn draft again.

### Manual compaction

Persist a request ID before sending. The waiting request goes after normal branch work, including work accepted while it waits. GET reports `queued`, `running` (handed to Durable), or a terminal `compacted` (with `entry`), `empty`, `stale`, `failed`, `cancelled`, or `no-completed-turn`. An unknown receipt returns 404. Retrying with the same ID recovers the existing receipt, including after restart; a different ID competing for the waiting slot returns `409 compaction_pending` with the holder's `requestId`.

Cancel only the waiting intent. If a native compaction is already running, `POST /cancel-compaction` returns `409 compaction_already_started`; if it has settled, the route returns the terminal receipt. This is separate from automatic context-overflow recovery.

### Ordered compaction and model switching

| Method and path                                                          | Use                                                         |
| ------------------------------------------------------------------------ | ----------------------------------------------------------- |
| `POST /compact-here?requestId=<id>`                                      | Queue manual compaction at this position. No body.          |
| `POST /switch-model?requestId=<id>`                                      | Queue an exact model switch with `{ provider, modelId }`.   |
| `GET /compact-here?requestId=<id>` or `GET /switch-model?requestId=<id>` | Recover the original command receipt without starting work. |

Save each request ID before sending. Submit operations in order and wait for each acceptance before submitting the next; no need to wait for a command to finish. `POST` returns `202` for `queued` or `running`, and `200` for terminal replay. A missing receipt returns `404`. The test client exposes `/compact-here <id>`, `/model <id> <provider> <model-id>`, `compact-here-status <id>` and `model-switch-status <id>`. `/model` reads the currently applied model, not the last queued choice.

`/compact-here` uses the current model and completes before later follow-ups start; `/compact` remains last in line. Ordered compaction reports `compacted` with its `entry`, `empty`, `stale`, `failed`, or `cancelled`. It does not create a prerequisite for a separately queued switch. Steering can still reach an active turn, and neither command interrupts it. Stop withdraws queued commands; neither command acquires a checkout claim.

A successful switch reports `applied` with `model`. `warning: "uncompacted-context"` on a queued or applied switch is advisory, evaluated at that point, and does not predict token cost or cache behavior. Nest never picks a substitute or compacts automatically. A model missing at acceptance returns `422 model_unavailable` without taking a slot. Reusing an accepted ID for a different model returns `409 model_switch_conflict`. If a previously accepted model disappears before application, the receipt reports `failed` with `reason: "model-unavailable"`. Later queued work is withdrawn. Prompt lookup reports `state: "not-run"`, `reason: "model-switch-failed"`, `switchRequestId`, and the original user `text`. Replaying the old prompt ID recovers its receipt; use a new ID to send it again deliberately.

### Delegate cancellation

Use the delegate's ID from the session tree, not its spawner's ID. `POST /chats/<id>/delegate-cancellation` needs no body or request ID: the first call records the intent, and later calls return current status. Read it after disconnect with GET. States are `not-requested`, `draining`, `cancelled`, and `failed`. A failed cancellation does not reopen input. Roots and ordinary forks return 404. New prompts to a marked delegate return `409 delegate_cancelled`; earlier accepted receipts and transcript history remain readable. Cancellation does not roll back tool effects.

### Checkout ownership and settlement

These routes work from any registered member of the session, including a fork. Job acknowledgment instead targets the exact conversation that owns the job.

| Method and path                   | Success                                | Use                                                                                                                                                                                                                  |
| --------------------------------- | -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /checkout`                   | `200` JSON                             | Read the registered `checkout`, root `session`, `holder` (root ID or `null`), `removal` (`removing`, `removed`, or `null`), and this session's active `settlement` (`null` or a settlement result plus `requestId`). |
| `POST /settlement?requestId=<id>` | `202` waiting or `200` recorded result | Request session-wide settlement. Save the request ID before sending; retry with the same ID. No body.                                                                                                                |
| `GET /settlement?requestId=<id>`  | `200` JSON                             | Read a recorded result without starting or retrying a settlement. Unknown requests return `404`.                                                                                                                     |
| `POST /jobs/<job-id>/acknowledge` | `200` job JSON                         | Record acknowledgment of one interrupted Bash job; response still has `state: "interrupted"` and adds `acknowledged: true`. Returns `404` if the ID is not an interrupted job on that conversation. No body.         |

If a prompt conflicts with another session's claim, show the `holder` and offer to open that session. To release a claim, settle the **holding session**. Settlement waits for work accepted before the request across its branches, including tracked background results. Later requests wait at the cutoff. Settlement doesn't stop work, remove files, or change the checkout.

- `waiting`: Poll the saved request ID. If another request ID is already active, a new request returns `409` with `code: "settlement_pending"` and the active `requestId`.
- `interrupted`: The result names the blocking `branch` and `job`. Let the user inspect the checkout and job before explicitly acknowledging that uncertainty on `/chats/<branch>/jobs/<job>/acknowledge`. Acknowledgment does not prove that the process exited and does not release the claim. Then retry the original settlement `POST` with the same request ID. Another interrupted job can block the retry.
- `cancelled`: The outcome has `reason` (`stopped`, `turn-failed`, or `worker-failed`). The request didn't release the claim. Inspect the failed work before issuing a fresh settlement with a new ID.
- `settled`: Earlier work drained and the session released its claim if it held one. This is a historical outcome: later work can have acquired the checkout by the time the client reads it. Use `GET /checkout` to see the current holder.

### Remove a managed worktree

`POST /remove-worktree` (no body) targets the selected session's recorded checkout. Confirm the exact path from `GET /checkout` with the user first. Removal is separate from settlement and does not delete the session or its history. There is no force option.

- `200 { status: "removed" }`: The checkout is removed. Repeating the request returns the same result.
- `409`: `claimed` includes the `holder`; `busy` means tracked work remains; `dirty` includes untracked, ignored, or index-hidden paths. `unreferenced-commits` means the worktree's current commit isn't its original base or reachable from a local branch, tag, or remote-tracking ref. Preserve the commit on a branch before retrying.
- `409 { status: "unverified", error }`: Nest could not confirm the recorded Git checkout. Admission stays blocked. Show the exact path for inspection rather than retrying automatically or trying a different checkout. If the response was lost, inspect `/checkout` before asking the user what to do.
- `422 { status: "not-provisioned" }`: The checkout isn't a Nest-managed worktree. Shared checkouts can't be removed through this route.

### Prompts and receipts

Send a UTF-8 JSON object with nonblank `text` and `requestId`. Request IDs can be up to 128 UTF-16 code units; JSON bodies are limited to 64 KiB. Use ordinary URL query encoding for request IDs and paths; do not concatenate raw values into URLs. Follow-ups can also send `loadSkills`, an array of up to eight distinct, exact skill names from the receiving workspace's trusted catalog. This is not supported on steers. Sending `/skill:name` as text does not select a skill.

For quoted feedback, include `citations` (up to eight). Each citation has `{ conversation, entry, message, part, start, end, expected }`. Use the display entry's original `conversationId` and `id`, and the assistant text block's `citation: { message, part }`. Those indices refer to the stored message and block, not their positions in the display arrays. `start` and `end` select a half-open UTF-16 range in that block's text; `expected` is the exact selected substring. Do not split a surrogate pair or count offsets against rendered Markdown. A mismatch rejects the entire prompt with `422 { code: "unresolved_citation", error }`, before admission. The next turn receives only the selected text as quoted evidence, not the rest of the source conversation. Send quoted feedback separately from `/nest-inspect`. A mixed request, malformed `--chat` selector, or nonexistent inspection source is rejected before admission (`422`, `code: "invalid_inspection_request"`).

`GET /prompt` returns `id` (the original receipt, a number or an opaque string) and `state`:

| State      | Meaning                                                                               |
| ---------- | ------------------------------------------------------------------------------------- |
| `queued`   | Accepted but not placed into the transcript.                                          |
| `running`  | Placed, not yet settled. It may be a steer in another prompt's turn.                  |
| `answered` | Settled with an answer entry. The turn's completed boundary may not be published yet. |
| `stopped`  | Stopped without an answer. Partial transcript and effects may remain.                 |
| `failed`   | Settled without an answer due to failure or an admission blocker.                     |

Optional fields: `submissionId` is the numeric Durable receipt once admitted (it can differ from `id`); `entry` is the placed prompt entry; `answer` is the answering entry; `turn` is the active turn's first entry when known; `reason` is a short outcome code; `holder` identifies the session holding a contested checkout. A held prompt keeps its original `id` after admission.

### Context overflow during a turn

Nest can compact older history and retry the rejected model request in the same turn. While it compacts, progress can show `compacting: true`; already placed prompts still report `running`, and unplaced prompts still report `queued`. Compaction doesn't replay completed tools or apply queued messages early. A steer sent during compaction can miss the current turn's last tool boundary and be placed at the final boundary instead, alongside the first queued follow-up.

If recovery fails, already placed prompts settle as `failed` with `reason: "model_error"` and retain their `entry`. Still-queued Durable inputs settle as `failed` with `reason: "run_failed"` and no `entry`; Nest-held prompts behind the failed turn can report `preceding-turn-failed`. Preserve those drafts in the client. Don't resubmit them automatically: an earlier tool may already have changed files even though the turn never produced an answer.

### Transcript, cursor, and progress shapes

`/view` returns `{ conversation, entries, before, progress, turns }`. `conversation` has `id` and, for a fork, `parent: { conversationId, at }`. `/history` returns `{ entries, before, turns }`. `/view` entries are oldest first; `/history` entries are newest first.

- **Catch-up:** `/view?after=<last-seen-id>` excludes that entry. For a large gap it can return only the newest window. Pass its `before` directly to `/history?before=<cursor>` to fill the gap. `before` is exclusive; `null` means no earlier page. Follow cursors until you reach or pass the saved position, discarding entries at or before it when catching up. Merge by entry ID in ascending order. Advance the saved position even across entries with no display messages. For a new attachment, page back only as far as the UI needs.
- **Entries:** Each has `id`, `conversationId` (the authoring branch, possibly an ancestor), `kind`, and `model` (an array of display messages, possibly empty). `user.content` is a string or text blocks; `assistant.content` is an array of `{ type: "text", text, citation: { message, part } }` or `{ type: "toolCall", id, name }` blocks; `toolResult` has `toolCallId`, `toolName`, `isError`, `content` (text blocks), and `truncated`. Match a tool result's `toolCallId` to its call's `id`. Tool-result text is capped at 16,384 UTF-16 code units. Do not require a known `kind` to advance the cursor. A cited prompt displays the user's own text in `model` and separately returns `citations` with the resolved `text` and source coordinates.
- **Turns:** `turns` contains known successful boundaries whose `last` entry is on the returned page. Each has `{ conversationId, first, last }`. Use `last` as the historical fork point; do not assume that stopped or failed turns can be forked. Refresh the latest window after progress goes idle if you need the just-completed boundary; it can change without a new entry ID.
- **Progress:** `/view.progress` and each `/watch` line contain `latestEntry` (number or `null`), `busy`, `turn` (first entry ID or `null`), `phase` (`idle`, `running`, `stopped`, or `failed`), `failure` (reason or `null`), `compacting`, `tools` (`{ callId, name, status }` items), and `generation` (`{ attempt, text }` or `null`). This is conversation-level status, not a queue or a receipt. Parse whole newline-delimited JSON records, not individual network chunks. On stream end or error, reconnect and reconcile against committed entries and prompt status.

Raw runtime documents, system instructions, images, reasoning, tool arguments, structured tool details, and provider diagnostics are not part of the transcript projection. Display text can still contain sensitive or untrusted content; render it as text or sanitized Markdown, and do not execute commands or automatically fetch resources it references.

### Files observed during a completed turn

Use `GET /turn-files?last=<turn-last-entry-id>` on the selected conversation. Take `last` from `turns` on a transcript page, not from the live turn's first entry or the transcript tip. Fetch this only when the user wants the file list; normal transcript reads do not include it.

On `200`, `source` is the branch that produced the observation and `checkout` is the absolute checkout path it sampled. `first` and `last` identify the turn, and `entry` identifies the observation record. A historical fork can read the observation for its last inherited turn even though the observation was written after the fork point. It cannot read observations for later turns outside its history.

- `status: "sampled"` includes `files: [{ path, change }, ...]`. Each path is relative to the recorded checkout and `change` is `added`, `modified`, or `removed`. An empty list means sampling succeeded and detected no changes.
- `status: "unavailable"` includes `reason`: `checkout-unavailable`, `too-many-files`, or `sample-failed`. The client must not show this as “no changes.”
- `404` means there is no indexed observation for that visible turn. This includes turns still finishing and older records without the lookup index. It is not a sampled empty list.

This is a stored before/after path observation, not a patch or proof of who edited the files. It remains readable if the checkout disappears or the daemon restarts. For a current diff, use the editor's Git view in the returned checkout if it still exists; don't substitute the project root or a different worktree.

### Usage and measurements

`GET /usage` returns `usage: { models, tools }` and an optional `runFailure` with a reason and entry/submission links. The totals count work by this branch only, not work inherited from a parent. They are recorded token counts and reported or calculated cost, not billing confirmation.

`GET /measurements?before=<entry-id>` returns `{ items, before }`, newest entries first. Each page scans at most 50 transcript entries; some entries have no measurements. Keep following the exclusive `before` cursor even if `items` is empty, until it is `null`. Items identify the authoring `conversation`, `entry`, and message index, with `timestamp` and optional `durationMs`. Model items include model/provider, stop reason, usage, optional average output rate, and diagnostic codes. Tool items include name, error flag, optional usage, and diagnostic codes. The page includes inherited measurements without adding them to the selected branch's totals. It excludes prompt text, tool output, and raw provider errors. These routes don't start work or collect host metrics.

### Branches and jobs

A tree response includes `root`, `start`, `branches` (`{ id, parent, at }`), and may include `title` and `delegates` (`{ id, spawner, at }`). Delegation is not fork ancestry. Fork responses have `status: "forked"` with `branch` and `at`, `status: "queued"`, or `status: "cancelled"` with `reason`. A busy-tip fork waits for the current turn to finish successfully. A start fork needs a recorded start boundary. Reuse the same request ID, point, and model selection to retry; poll or cancel a queued fork on its source conversation. A different selection for a recorded ID returns `409 fork_selection_conflict`.

`GET /models` is installation-wide (no conversation prefix). It lists `{ provider, modelId, name, contextWindow }` from the loaded catalog, not a provider entitlement check. Pass `provider` and `modelId` together on `POST /fork` to choose an exact model for the child, including a queued tip fork. Nest does not substitute another model; an unknown exact pair returns `422 fork_model_unavailable` and does not consume the request ID. Replaying an accepted selection still returns the recorded receipt if the pair has since left the catalog. `GET /model` reports the configured reference, even if no longer available. These routes do not change the source branch or startup defaults.

### Session titles

`POST /title` with `{ "title": "Release notes" }` sets the root session's title from any of its branches. Leading and trailing whitespace is trimmed; the result must be one line of 1–160 UTF-16 code units. Success returns `{ root, title }`. Send `{ "title": null }` to clear it; success returns JSON `null`. Invalid titles return `422` with `code: "invalid_session_title"`. Read the title from the session tree or the project session list. It is display metadata, not branch prompt context. A manual title or clear always wins over an in-flight generation. Clearing suppresses automatic naming until explicitly requested again.

The installed daemon tries once to name an untitled session after its third successful interactive turn. Turns on all session members count together while automatic naming is enabled, and a restart does not reset the count. Nest does not retitle on every turn. `POST /auto-name?requestId=<id>` explicitly generates or refreshes a title from any session member, with no request body. Use a non-reserved ID and replay it to recover the same request; `409 title_pending` names an already active request. POST returns `202` for `queued` or `running`, otherwise `200`. `GET /auto-name` reads the latest receipt (`GET /auto-name?requestId=<id>` selects a specific one); unknown requests or sessions return `404`. Receipts include `requestId` and `status`, with a `model` ref when `running` or `named`, a `title` when `named`, and a `reason` when `skipped` or `failed`. To regenerate over a manual title, clear it first. An interrupted dispatch is not automatically retried; submit a new ID to try again.

Naming uses one model request without tools or a transcript entry. It samples completed prompt and final-answer text from the root and up to 23 other recent branches or delegates, visiting each before adding more turns from the same branch. It preserves the earliest sampled root prompt, avoids duplicating inherited history, and caps the excerpt at 12,000 UTF-16 units. It does not include tool results, reasoning, images, raw citations, investigation prompts, or scheduled instructions. Final answers can themselves quote earlier material. The excerpt goes to the root's configured provider, even when requested from a fork on a different provider. Nest prefers a few small catalog models there, otherwise ranks available fitting models by estimated uncached input plus 64 output tokens at Pi catalog rates. A failed request does not try additional models.

### Name an individual fork

`POST /chats/:id/branch-title` with `{ "title": "Compare SQLite WAL" }` updates that fork only and returns `{ branch, title }`. Send `{ "title": null }` to clear it. Names are trimmed, single-line display labels of 1–160 UTF-16 code units; invalid names return `422 invalid_branch_title`. Roots and delegate threads are not forks and return `404`. The `/tree` response includes an optional `title` on each `branches` item. The top-level title still names the session.

The installed daemon names an unnamed fork in the background after a successful user turn. The naming request uses only a short excerpt of the first successfully answered user input placed on the fork, not inherited messages, outputs, or attachments. A successful Claude Code handoff can also supply that first input; the naming request uses the fork's configured Nest model, not Claude Code. Manual edits, including clearing a name, win over automatic naming. There is no automatic retry after a failed or interrupted dispatch. Names never enter model context.

### Merge a branch's findings back to its parent

On the source fork, `POST /merge-back?requestId=<id>` reserves a summary of the new source range, `GET /merge-back?requestId=<id>` reads the receipt, and `POST /cancel-merge-back?requestId=<id>` cancels work that has not been appended. The POSTs take no body. Use the same source and request ID to recover after disconnect. `queued` returns `202` on request and `200` on poll; terminal states are `delivered` (with the parent's `entry` ID), `empty`, `failed`, and `cancelled`. Submitting on a conversation without a fork parent returns `422` with `code: "merge_back_requires_parent"`.

Nest summarizes only the new range with the source model and appends the result as passive context on the immediate parent. No Git merge or parent turn is started. The parent entry is `kind: "nest.merge-back"` and includes `mergeBack: { source, from, through }`, where `from` is exclusive. Display it as a branch summary, not a user-authored prompt. After delivery, cancellation returns the recorded outcome and does not remove the summary.

### Bash jobs

`POST /jobs/<job-id>/cancel` targets one handed-off Bash job on its owning conversation. It returns the current terminal job state; a repeat returns the recorded outcome. An unknown job on that conversation returns `404`. This does not stop its foreground turn or other jobs. When a handle was lost at restart, the outcome can be `interrupted`, not `cancelled`.

The job states are `running`, `completed` (with `exitCode`), `failed`, `cancelled`, and `interrupted`. Job completion and delivery of its report to the conversation are separate. `interrupted` after a daemon restart means Nest did not recover the outcome, not that the process is known to have exited.

## Project routes

These routes are unprefixed and require `checkout` in the query: an absolute path in an existing Git checkout. Linked checkouts of the same repository share project history. Keep using the returned session checkout when showing files or diffs.

| Method and path                  | Success                                          | Use                                                                                                                                                                                   |
| -------------------------------- | ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /project/chats`             | `200 { chats: [{ id, checkout, title? }, ...] }` | List existing sessions. A historical checkout can be gone.                                                                                                                            |
| `POST /project/chats`            | `201 { id, checkout, base? }`                    | Create a session. Supply `requestId` in the query to make creation retryable.                                                                                                         |
| `GET /project/policy`            | `200 { mode, base }`                             | Read checkout mode (`shared` or `worktree`) and configured default base.                                                                                                              |
| `POST /project/worktree-base`    | `200 { status: "saved" }`                        | Set `{ base: null }` for automatic selection, or set `base` to `{ kind: "local", branch }` or `{ kind: "remote", remote, branch }`. Affects future worktrees, not existing checkouts. |
| `POST /project/enable-worktrees` | `200 { mode: "worktree" }`                       | One-way opt-in when the project is idle. `409` with `code: "project_busy"` and `session` means no change was made.                                                                    |

Creation accepts no body or `{ "base": { "kind": "local", "branch": "main" } }` for a one-off override in worktree mode. A remote override adds `remote` and uses `kind: "remote"`. It doesn't change the saved default. Shared-mode creation with a base returns `422` (`base_requires_worktree_mode`). Worktree creation returns the pinned `base` with `commit` and `reason` (`local-only`, `explicit-local`, `explicit-remote`, or `remote-default`), plus `ref` or `remote` when applicable. Retry with the same request ID and original arguments to recover the same checkout and pinned base; a different explicit base on an existing request returns `409`.

Before offering worktree opt-in, make checkout inspection, settlement, and interrupted-job acknowledgment available in the same client. Other general runtime settings still do not have client routes. Don't work around that by editing the daemon's startup config.

## Handle errors

Decode HTTP status first. Error responses are JSON, with an `error` string and/or structured fields. Don't depend on exact human-readable text.

| Status                           | Client behavior                                                                                                                                                                                                           |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `400`, `413`                     | Fix invalid input or reduce the body size; don't resend unchanged in a loop.                                                                                                                                              |
| `404`                            | Distinguish an absent session from an unknown prompt or fork on that session. Don't create a new session automatically to recover a lost receipt.                                                                         |
| `409`                            | Surface the conflict. A checkout claim conflict includes `holder`; busy project opt-in includes `session`. Don't silently run in a different checkout.                                                                    |
| `422`                            | Show the rejected fork boundary (`code: "fork_boundary"` and `reason`), invalid skill selection (`code: "invalid_skill_selection"`), a non-project conversation (`code: "not_project_session"`), or a provisioning error. |
| `500`, `503`, or connection loss | Treat an in-flight write as uncertain. Reconnect and check the original ID before retrying an operation that has a request ID. Don't blindly replay non-idempotent operations.                                            |
