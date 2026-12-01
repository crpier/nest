# Bash handoff probe

Run from this directory with Bash and Node 24 or newer:

```sh
npm ci --ignore-scripts
npm run probe
```

Type check using the Nest root's installed TypeScript and Node types:

```sh
../../node_modules/.bin/tsc --noEmit --strict --target ES2024 --module NodeNext \
  --allowImportingTsExtensions --erasableSyntaxOnly --skipLibCheck --types node \
  --typeRoots ../../node_modules/@types handoff.test.ts storage-gate.ts
```

The probe uses Pi Durable 1.5.2, a faux provider, and real temporary SQLite. It calls the public Harness directly: no daemon, network provider, Durable internals, or second scheduler. A conversation-owned background task launches Bash once. The foreground tool races Bash exit against the handoff deadline. On exit first it returns the output to the current turn without a marker or follow-up. On timeout it commits a handoff marker and returns the job ID. On cancellation it reads the marker using an uncancelled context: if absent it aborts the job and waits for exit; if present it leaves the job alone. Handoff ends foreground waiting; it does not transfer task ownership or relaunch Bash. The foreground/handoff rendezvous in this probe is in memory, not a recovery protocol.

## Observed results

On Node 26.13.1 all eight cases and the strict type check passed. The fixed Bash fixture writes its PID to a file and normally waits for stdin. The fast case exits without waiting; the faux model receives its output as a foreground tool result, with one recorded PID, a completed task, no handoff marker and no completion follow-up. Slow cases use 25 ms in place of the two-minute foreground deadline.

| Stop call starts                                                     | Observed outcome                                                                                                                                                                                           |
| -------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Initial job creation submitted to the storage adapter, before SQLite | No Bash or tool-visible job ID while paused. After release `createTask` returns the stored ID; the job ends aborted with no marker or follow-up. If Bash launches after release it must exit on `SIGTERM`. |
| Before the timer                                                     | Bash exits on `SIGTERM`; no marker or follow-up.                                                                                                                                                           |
| After the timer, before entering the handoff commit                  | Bash exits on `SIGTERM`; no marker or follow-up.                                                                                                                                                           |
| Handoff commit in flight at the adapter, before SQLite               | No durability receipt at Stop invocation. Stop waits; the marker is stored and Bash survives.                                                                                                              |
| Handoff commit in flight at the adapter, after SQLite                | One durability receipt at Stop invocation. Stop waits; the marker remains stored and Bash survives.                                                                                                        |
| After the handoff commit, before the tool returns the job ID         | Bash survives despite the original turn being aborted.                                                                                                                                                     |
| After the model receives the job ID and starts another tool          | Bash survives.                                                                                                                                                                                             |

The typed `Storage` wrapper gates a single batch at the adapter boundary, before forwarding to SQLite or after SQLite's durability receipt but before `Storage.commit` returns to Durable. It does not pause inside a SQLite transaction. In all three gated cases the foreground's abort signal is still unset while the gate is closed and is set when Stop completes. Every Stop case verifies withdrawal of an already queued prompt. Every survivor is released only after Stop completes; the task result matches the original PID and the fixture logs exactly one launch. The reporter submits completion twice under one request ID; the transcript and faux model each receive it once.

**Ordering gap:** If “Stop before the marker kills Bash” means Stop **invoked** before the marker exists on disk, the pre-SQLite case does not meet that rule. The handoff commit was already admitted, and Durable 1.5.2 stored it before Stop took effect. Stop before the handoff commit is admitted does kill Bash. A post-commit Stop can suppress the original job-ID result, so production clients would need a way to discover the surviving job.

The probe does not establish daemon crash recovery, stopping a child process tree, explicit job Stop, completion delivery while the receiving conversation is busy, or the race where Bash exits during the marker write. Once-only here means deduplication of a repeated submission in one session, not crash-safe delivery.
