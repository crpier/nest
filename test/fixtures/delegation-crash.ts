// Pause the writer at a delegate spawn or at its answer delivery commit.
import assert from "node:assert/strict";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { gateStorage } from "../../experiments/bash-handoff/storage-gate.ts";
import { resolveCheckout } from "../../src/project.ts";
import { openDelegation } from "./delegation.ts";

const [, , cwd, position, boundary = "delivery"] = process.argv;
assert.ok(cwd && (position === "before SQLite" || position === "after SQLite"));
assert.ok(boundary === "spawn" || boundary === "delivery");
const gate = gateStorage(
	await openNodeSqliteStorage(join(cwd, "durable.sqlite")),
	(write) =>
		boundary === "spawn"
			? write.type === "entry" && write.value.kind === "nest.delegate-spawn"
			: write.type === "submission" && !!write.value.requestId?.includes(":answer:"),
	position,
);
const { catalog, branches, delegation } = await openDelegation(
	cwd,
	[
		boundary === "spawn"
			? fauxAssistantMessage([fauxToolCall("delegate", { brief: "Record the result" })], {
					stopReason: "toolUse",
				})
			: fauxAssistantMessage("A saved delegate answer."),
	],
	gate.storage,
);
const root = await catalog.createProjectSession(
	await resolveCheckout(cwd),
	{ model: { provider: "faux", modelId: "faux-1" } },
	context,
);
if (boundary === "spawn") {
	await branches.submit(root.id, { text: "Start a delegate", requestId: "start", mode: "followUp" }, context);
} else {
	await delegation.spawn(root.id, { id: "saved", brief: "Record the result" }, context);
}
await gate.reached;
process.send?.("commit-reached");
setInterval(() => {}, 1000);
