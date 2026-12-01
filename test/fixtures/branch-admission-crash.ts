// Stop at the summary append or later prompt transfer in the production admission path.
import assert from "node:assert/strict";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { gateStorage } from "../../experiments/bash-handoff/storage-gate.ts";
import { openAdmission, sourceBranch } from "./branch-admission.ts";

const [, , directory, boundary, position] = process.argv;
assert.ok(
	directory &&
		(boundary === "append" || boundary === "transfer") &&
		(position === "before SQLite" || position === "after SQLite"),
);
const storage = await openNodeSqliteStorage(join(directory, "admission.sqlite"));
const gate = gateStorage(
	storage,
	(write) =>
		boundary === "append"
			? write.type === "entry" && write.value.kind === "nest.merge-back"
			: write.type === "submission" && write.value.requestId === "C",
	position,
);
const started = Promise.withResolvers<void>();
const finish = Promise.withResolvers<void>();
const { branches, parent } = await openAdmission(
	[
		async () => {
			started.resolve();
			await finish.promise;
			return fauxAssistantMessage("A done.");
		},
		fauxAssistantMessage("B done."),
	],
	gate.storage,
);
const { source, delivery } = await sourceBranch(parent);
await branches.submit(parent.id, { text: "A", requestId: "A", mode: "followUp" }, context);
await started.promise;
await branches.submit(parent.id, { text: "B", requestId: "B", mode: "followUp" }, context);
await branches.deliverMergeBack(source.id, delivery, context);
const receipt = await branches.admitPrompt(
	parent.id,
	{ text: "C", requestId: "C", mode: "followUp" },
	context,
);
assert.equal(receipt.kind, "held");
finish.resolve();
await gate.reached;
process.send?.("commit-reached");
setInterval(() => {}, 1000);
