// Leave a completed Git worktree, but no session, when the parent test kills this writer.
import assert from "node:assert/strict";
import { ensureWorktree, openProbe, planProvision } from "./provision-worktree.ts";

const [, , store, original, checkout] = process.argv;
assert.ok(store && original && checkout);
const harness = await openProbe(store);
await planProvision(harness, original, checkout);
await ensureWorktree(harness);
process.send?.("worktree-created");
setInterval(() => {}, 1000);
