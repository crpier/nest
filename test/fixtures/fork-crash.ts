// Stop the process at a fork's SQLite commit without relying on timing or internal scheduler hooks.
import assert from "node:assert/strict";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { gateStorage } from "../../experiments/bash-handoff/storage-gate.ts";
import { BranchRuntime, branchRuntimeExtension, branchSettings } from "../../src/branch-runtime.ts";
import { recordSessionStart } from "../../src/session-catalog.ts";

const [, , directory, position] = process.argv;
assert.ok(directory && (position === "before SQLite" || position === "after SQLite"));
const storage = await openNodeSqliteStorage(join(directory, "branch.sqlite"));
const boundary = gateStorage(
	storage,
	(write) => write.type === "conversation" && write.value.parent !== undefined,
	position,
);
const entered = Promise.withResolvers<void>();
const release = Promise.withResolvers<void>();
const provider = fauxProvider();
provider.setResponses([
	async () => {
		entered.resolve();
		await release.promise;
		return fauxAssistantMessage("A finished.");
	},
	() => new Promise(() => {}),
]);
const models = createModels();
models.setProvider(provider.provider);
const registry = createRegistry();
registry.install(branchRuntimeExtension);
const harness = await Harness.open(boundary.storage, { models, registry, settings: branchSettings }, context);
const source = await harness.root(context, {
	agent: { model: { provider: "faux", modelId: "faux-1" } },
	init: recordSessionStart,
});
const branches = new BranchRuntime(harness);
await branches.submit(source.id, { text: "A", requestId: "A", mode: "followUp" }, context);
await entered.promise;
assert.deepEqual(await branches.forkTip(source.id, { id: "fork-a" }, context), { status: "queued" });
await branches.submit(source.id, { text: "B", requestId: "B", mode: "followUp" }, context);
release.resolve();
await boundary.reached;
process.send?.("fork-commit");
// The parent kills this process while the commit is held.
setInterval(() => {}, 1000);
