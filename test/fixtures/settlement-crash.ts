// Commit a settlement cutoff while a handed-off process is still live, then wait to be killed.
import assert from "node:assert/strict";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import {
	acceptLaterPrompt,
	advance,
	bashCall,
	claim,
	createBranch,
	openProbe,
	requestSettlement,
} from "./settlement.ts";

const [, , state, cwd] = process.argv;
assert.ok(state && cwd);
const storage = await openNodeSqliteStorage(join(state, "settlement.sqlite"));
const { harness, root, branches } = await openProbe(
	cwd,
	[bashCall, fauxAssistantMessage("Job handed off.")],
	storage,
);
const child = await createBranch(root);
assert.deepEqual(await claim(harness, root.id), { status: "acquired" });
const input = await branches.submit(
	child.id,
	{ text: "Start Bash", requestId: "job", mode: "followUp" },
	context,
);
assert.equal((await input.wait(context)).status, "done");
await requestSettlement(root, child, [input.id]);
await acceptLaterPrompt(root, child);
assert.equal(await advance(harness), "waiting");
process.send?.("cutoff-stored");
setInterval(() => {}, 1000);
