// Faux harness exercising the production BranchRuntime admission path.
import assert from "node:assert/strict";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import type { FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, Harness, MemoryStorage } from "@earendil-works/pi-durable";
import type { Conversation, ConversationId, Storage } from "@earendil-works/pi-durable";
import { BranchRuntime, branchRuntimeExtension, branchSettings } from "../../src/branch-runtime.ts";

export async function openAdmission(
	responses: Array<FauxResponseStep>,
	storage: Storage = new MemoryStorage(),
) {
	const models = createModels();
	const provider = fauxProvider();
	provider.setResponses(responses);
	models.setProvider(provider.provider);
	const registry = createRegistry();
	registry.install(branchRuntimeExtension);
	const harness = await Harness.open(
		storage,
		{ models, registry, settings: { ...branchSettings, retry: { enabled: false } } },
		context,
	);
	const parent = await harness.root(context, { agent: { model: { provider: "faux", modelId: "faux-1" } } });
	harness.resume();
	return { harness, parent, branches: new BranchRuntime(harness) };
}

export async function sourceBranch(parent: Conversation) {
	const from = (
		await parent.commit((tx) => tx.appendEntry(parent.id, { kind: "fixture.fork-point" }), context)
	).id;
	const source = await parent.fork(from, { ownership: { kind: "ownerless" } }, context);
	const through = (
		await source.commit((tx) => tx.appendEntry(source.id, { kind: "fixture.child-work" }), context)
	).id;
	return { source, delivery: { id: "summary", from, through, summary: "First merge finding." } };
}

export async function waitForAdmissionTask(harness: Harness, receiver: ConversationId) {
	const page = await harness.commit(
		(tx) =>
			tx.scanTasks({ conversationId: receiver, kind: "nest.drain-branch-admission", order: "descending" }, 1),
		context,
	);
	assert.ok(page.items[0]);
	const task = await harness.waitForTask(page.items[0].id, context);
	assert.equal(task.state.outcome.status, "completed", JSON.stringify(task.state.outcome));
}
