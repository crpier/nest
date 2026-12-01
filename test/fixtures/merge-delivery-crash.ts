// Hold the receiver's append commit so the parent test can kill the writer on either side of SQLite.
import assert from "node:assert/strict";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { gateStorage } from "../../experiments/bash-handoff/storage-gate.ts";
import { acceptLaterPrompt, acceptSummary, createSource, openProbe, summaryKind } from "./merge-delivery.ts";

const [, , directory, position] = process.argv;
assert.ok(directory && (position === "before SQLite" || position === "after SQLite"));
const storage = await openNodeSqliteStorage(join(directory, "merge.sqlite"));
const boundary = gateStorage(
	storage,
	(write) => write.type === "entry" && write.value.kind === summaryKind,
	position,
);
const running = Promise.withResolvers<void>();
const release = Promise.withResolvers<void>();
const { parent, branches } = await openProbe(
	[
		async () => {
			running.resolve();
			await release.promise;
			return fauxAssistantMessage("A answered.");
		},
		fauxAssistantMessage("B answered."),
	],
	boundary.storage,
);
const source = await createSource(parent);
await branches.submit(parent.id, { text: "A", requestId: "A", mode: "followUp" }, context);
await running.promise;
const b = await branches.submit(parent.id, { text: "B", requestId: "B", mode: "followUp" }, context);
await acceptSummary(parent, source.id, b.id);
await acceptLaterPrompt(parent);
release.resolve();
await boundary.reached;
process.send?.("delivery-commit");
setInterval(() => {}, 1000);
