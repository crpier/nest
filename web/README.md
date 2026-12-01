# Nest web development

The SolidJS client attaches to an existing Nest daemon. The browser talks to a same-origin, IPv4-loopback Vite bridge; the bridge forwards only the routes the client uses to the configured Unix socket. It does not launch the daemon, read its database or credentials, or expose public HTTP. Static build output alone cannot attach to a socket. Do not expose the development server on a network.

Run against a daemon from the same checkout. These commands use fish:

```fish
cd ~/Projects/nest
npm ci --ignore-scripts
env NEST_WEB_SOCKET="$HOME/.local/state/nest/nest.sock" npm run web:dev
```

Open `http://127.0.0.1:4317`. To avoid generating live work, use the disposable daemon described in [CLIENT-API.md](../CLIENT-API.md) and set `NEST_WEB_SOCKET` to its printed socket path instead. The `npm run test:web` suite starts and stops its own disposable daemons and loopback bridges on ephemeral ports. It needs Chromium (`CHROMIUM_BIN` if not `/usr/bin/chromium`). To collect screenshots and a walkthrough, set `NEST_DEFAULT_ARTIFACTS` to an output directory; recording also requires Playwright’s ffmpeg (`npm exec -- playwright-core install ffmpeg`).

For progress and council audit updates, show fresh screenshots inline and embed walkthrough videos with playback controls. Capture against a disposable faux-provider daemon so the media does not include private work or credentials.

The browser allows two continuous chat streams per origin so open tabs cannot starve HTTP/1.1 writes. Additional tabs remain usable with one-second snapshot updates and take a streaming slot when one frees up. A timed-out prompt write keeps its original request ID for a status check or safe retry. Tabs attached to the same branch on this origin wait for placement of an earlier follow-up, model switch, or ordered compaction before submitting a later one. A status check never resends a write.

## Sidebar machines

One sidebar mixes sessions from every configured workspace and machine. Active sessions are listed at the top without a heading, with a Draft pill on rows that have unsent text. Working (including waiting), Snoozed, and Settled are independently collapsible sections that appear only when nonempty. Machine labels disambiguate similarly named projects. A remote machine is an explicit, trusted Unix-socket connection supplied to Vite, not a discovery or credential-sharing feature. Use matching Nest versions on all hosts. Keep approval-managed work machines out of the list unless explicitly approved.

For an SSH-accessible lab machine, an operator can forward its private Nest socket before starting Vite (adjust the paths and SSH host):

```fish
ssh -N -L "$HOME/.local/state/nest-lab.sock:/home/alex/.local/state/nest/nest.sock" lab
```

Create a local JSON file such as `machines.json` with the absolute **local** socket path:

```json
[{ "id": "lab", "label": "Lab", "socket": "/home/alex/.local/state/nest-lab.sock" }]
```

```fish
env NEST_WEB_SOCKET="$HOME/.local/state/nest/nest.sock" NEST_WEB_MACHINES="$PWD/machines.json" npm run web:dev
```

The chat composer grows to 15 visual lines on browsers with CSS `field-sizing`; older browsers can resize it manually. Short viewports leave room for notices and Send.

Only the explicitly configured endpoints are attached. A machine that drops offline leaves its last known rows visible as offline until it returns. An open tab stays bound to the actual installation ID for both local and remote sockets. If another installation replaces it at the same socket path, writes for the old installation fail. Reloading a previously bound session asks you to choose a session rather than reusing the old numeric ID on the replacement.

Snoozing moves a session to a browser-only shelf; it neither stops nor reschedules work. A row with a draft stays at the top regardless of its status; an existing snooze can still be cleared and applies again if the draft is cleared before it expires. Drafts are tab-local and reappear when the corresponding session or branch is reopened. If a machine is offline at reload, the tab can still show its draft rows from the last known index. Cached rows are noninteractive until the machine and session are verified again. **Settled** reflects successful daemon settlement; submitting new work reopens a settled session. The daemon cannot reconstruct whether a session was reopened after a settlement from before the sidebar began recording that state. **Done** marks a successful, idle completion for up to ten minutes or until you open the session, whichever comes first.

## Feature coverage

- Implemented in the first slice: project selection and shared session creation, session tree navigation, streaming versus committed transcript, older history, visible tool calls and results, durable prompt receipts, queue withdrawal, steering, foreground Stop, historical and start forks, and recovery of fork requests. Completed messages reveal **Fork here** on hover or keyboard focus. It stays visible on touch devices. Switching branches keeps the sidebar and current transcript in place while the destination loads. The composer is read-only during the switch, and an older response cannot override a newer selection. If the destination transcript or branch tree fails to load, retry or stay on the current branch without losing its draft. Navigation from the visible branch tree keeps the current checkout, including when the session was opened from a fresh link. The UI shows scheduled and goal inputs as such, and renders branch summaries as passive context.
- Branch actions: tip forks with the current or an exact catalog model; ordered model switching; compaction at the current queue position or after the queue drains; session rename, clear, and auto-name; and passive merge-back from a fork. The panel keeps recoverable request IDs with their original branch and selection and shows queued and terminal receipts separately. If the daemon reports an existing compaction or auto-name request, Branch actions can inspect that receipt without resubmitting it.
- Open **Vim shortcuts** in the header or sidebar and enable **Vim navigation**. The preference is stored in this browser. `g s`, `g b`, and `g t` go to sessions, the session tree, and the transcript; `g p` opens the project picker. `j`/`k` move focus, `gg`/`G` go to the ends of the loaded region, and `d`/`u` scroll a half page. Use `h`/`l` to close/open disclosures or scroll focused code and tables sideways. `+`/`-` resize the composer where manual resizing is available. `a` opens contextual actions; `?` shows help.
- Press `f` for fixed action labels: `wr` (write), `se` (send or queue), `mo` (model), `ba` (branch actions), `co` (checkout), `bg` (background work), `pr` (project), `cc` (Claude Code), `he` (earlier messages), and `re` (receipts). An unavailable action leaves its label unused; more controls appearing does not renumber it. Use `j`/`k` to pick a session, branch, or message, and `a` to open its menu. There, `f` shows the same labels for the same actions: `op` (open), `cp` (copy), and `fo` (fork), where applicable.
- Press `F` (Shift+f) for temporary numbered labels on all visible controls, including list items. Type a label to **focus**, not activate, its control; then use Enter or Space as appropriate. The active dialog, menu, or mobile sidebar limits where hints can go. Use `j`/`k`, scrolling, or Tab to reach controls outside the visible area. After scrolling, press Escape and reopen hints. If a target goes away, Enter will not fall through to a different action. Native model selection uses the browser's usual keyboard controls.
- Press `i` to enter the composer; Escape leaves a text field without changing its contents. Typing, IME, clipboard shortcuts, and standard keyboard navigation still work. Vim navigation controls Nest's UI, not text editing or the browser itself.
- Right-click a session to open it, copy its link, or snooze or unsnooze it. Right-click a thread in the session tree for navigation and links, or a message to copy its text or fork at a completed answer. **Shift+F10** opens the menu on focused sidebar controls, message groups, and **Fork here** buttons. Selected text, links, and tool details retain the native browser menu. Copied links include the installation identity so they cannot silently open the same numeric ID on a different daemon.
- Click the model name beside the composer to change models on the current branch. Select an exact model from the attached daemon’s catalog and queue the switch. Earlier work keeps its model; the composer only shows the new model after the switch is applied. Your draft is unchanged.
- Fork names appear in the header and session tree. Open **Branch actions → Rename branch** to set or clear just that fork’s name. The daemon can name an unnamed fork in the background after a successful user turn; a manual edit always wins. The **Session name** controls still apply to the whole session.
- There is no separate automation panel. Ask Nest in chat to manage a scheduled loop or set, check, pause, resume, or clear a goal. For example: “Keep working until the tests pass, for up to five automatic turns.” Automatic goal turns can report progress but cannot change the goal or its budget. Scheduled prompts and goal continuations stay labeled in the timeline. The daemon runs both when the browser is closed.
- **Background work** appears beside the checkout when the selected conversation has handed-off Bash jobs or is a delegate. Stop one job without stopping the foreground turn, or open a delegate from the session tree to cancel it and its descendants. After an interruption, check the workspace before acknowledging it: acknowledgment neither confirms process exit nor releases the checkout. If a write response is lost, the panel checks that exact target without resending the action. An unchanged read does not clear the warning or enable the same action. Unrelated actions remain available. This unresolved status follows the conversation as you navigate within the connected installation in the current tab.
- Select a registered checkout path to see who holds it or open the holding session. **Settle session** waits for work already accepted across the session, pauses loops and goals, and releases its claim when the work finishes; it neither stops work nor deletes files. If an interrupted Bash job blocks settlement, open that exact job, check the workspace before acknowledging, then return and retry the original request. The current tab keeps the request ID across reload and checks it without resending, even if another settlement is now active. The displayed holder is current as of the last successful read, not proof that a completed settlement still owns or has released the checkout today. The dialog rechecks ownership on reconnect before enabling writes.
- Next: worktree policy, base selection, and safe removal.
- Also outstanding: citations and explicit skill selection, Inspect, file observations, usage and measurements, and the runtime timeline. Conversation history stays owned by Nest. No second scheduler or copy of the transcript database is needed.

Use [CLIENT-API.md](../CLIENT-API.md) as the wire reference. OpenCode’s Solid application and T3 Code are interaction references; Vercel’s [AI SDK UI transport guide](https://ai-sdk.dev/docs/ai-sdk-ui/transport) informs the separation of transport, streaming state, and transcript rendering. Nest keeps its own cursor and receipt protocol rather than translating it into AI SDK events.
