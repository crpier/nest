// Kill the writer at the atomic transfer from generated summary to parent admission.
import assert from "node:assert/strict";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { gateStorage } from "../../experiments/bash-handoff/storage-gate.ts";
import { openAdmission } from "./branch-admission.ts";

const [, , directory, position] = process.argv;
assert.ok(directory && (position === "before SQLite" || position === "after SQLite"));
const storage = await openNodeSqliteStorage(join(directory, "source.sqlite"));
let receiver: ConversationId | undefined = undefined;
const gate = gateStorage(
	storage,
	(write) =>
		write.type === "task" &&
		write.value.kind === "nest.drain-branch-admission" &&
		write.value.conversationId === receiver,
	position,
);
const { parent, branches } = await openAdmission(
	[fauxAssistantMessage("Generated before restart.")],
	gate.storage,
);
receiver = parent.id;
const forkPoint = await parent.commit(
	(tx) => tx.appendEntry(parent.id, { kind: "fixture.fork-point" }),
	context,
);
const child = await parent.fork(forkPoint.id, { ownership: { kind: "ownerless" } }, context);
await child.commit(
	(tx) =>
		tx.appendEntry(child.id, {
			kind: "fixture.child-work",
			model: [{ role: "user", content: "Pinned child work", timestamp: 1 }],
		}),
	context,
);
await branches.requestMergeBack(child.id, "restart", context);
await gate.reached;
process.send?.("commit-reached");
setInterval(() => {}, 1000);
