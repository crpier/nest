// Offline receiver-side proof: one prepared summary and one later prompt, not a general branch queue.
import assert from "node:assert/strict";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import type { FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import {
	createRegistry,
	defineDoc,
	defineExtension,
	defineTask,
	GenerationTask,
	Harness,
	hook,
	MemoryStorage,
	runEndTask,
} from "@earendil-works/pi-durable";
import type {
	Conversation,
	ConversationId,
	EntryId,
	Storage,
	SubmissionId,
} from "@earendil-works/pi-durable";
import { BranchRuntime, branchRuntimeExtension, branchSettings } from "../../src/branch-runtime.ts";

export const summaryKind = "nest.probe.merge-back";
export const summaryText = "Merge-back summary: the child verified the alternate approach.";
const model = { provider: "faux", modelId: "faux-1" };

export const Delivery = defineDoc<{
	item?: {
		id: string;
		after: SubmissionId;
		source: ConversationId;
		from: EntryId;
		through: EntryId;
		outcome: { status: "pending" } | { status: "delivered"; entry: EntryId } | { status: "cancelled" };
	};
	later?: { text: string; requestId: string };
}>({
	kind: "nest.probe.merge-delivery",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({}),
	checkpointWhen: () => false,
});

export const Watermark = defineDoc<{ through?: EntryId }>({
	kind: "nest.probe.merge-watermark",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({}),
	checkpointWhen: () => false,
});

export async function openProbe(responses: Array<FauxResponseStep>, storage: Storage = new MemoryStorage()) {
	const models = createModels();
	const provider = fauxProvider();
	provider.setResponses(responses);
	models.setProvider(provider.provider);
	const registry = createRegistry();
	registry.install(branchRuntimeExtension);
	registry.install(deliveryExtension);
	const harness = await Harness.open(
		storage,
		{ models, registry, settings: { ...branchSettings, retry: { enabled: false } } },
		context,
	);
	const parent = await harness.root(context, { agent: { model } });
	const branches = new BranchRuntime(harness);
	return { harness, parent, branches };
}

export async function createSource(parent: Conversation) {
	const forkPoint = await parent.commit(
		(tx) => tx.appendEntry(parent.id, { kind: "fixture.fork-point" }),
		context,
	);
	const source = await parent.fork(forkPoint.id, { ownership: { kind: "ownerless" } }, context);
	await source.commit((tx) => tx.appendEntry(source.id, { kind: "fixture.child-work" }), context);
	return source;
}

export function acceptSummary(parent: Conversation, source: ConversationId, after: SubmissionId) {
	return parent.commit(async (tx) => {
		const delivery = await tx.doc(Delivery, parent.id);
		const id = "summary-1";
		if (delivery.item?.id === id) {
			return;
		}
		const fork = (await tx.conversation(source))?.parent;
		const through = await tx.latestEntryId(source);
		assert.ok(fork?.conversationId === parent.id && through);
		const { through: previous } = await tx.doc(Watermark, source);
		delivery.item = { id, after, source, from: previous ?? fork.at, through, outcome: { status: "pending" } };
	}, context);
}

export function acceptLaterPrompt(parent: Conversation) {
	return parent.commit(async (tx) => {
		const delivery = await tx.doc(Delivery, parent.id);
		assert.equal(delivery.item?.outcome.status, "pending");
		delivery.later = { text: "C", requestId: "C" };
	}, context);
}

export function releaseLaterPrompt(parent: Conversation) {
	return parent.commit(async (tx) => {
		const delivery = await tx.doc(Delivery, parent.id);
		if (delivery.item?.outcome.status !== "delivered" || !delivery.later) {
			return;
		}
		const { text, requestId } = delivery.later;
		const submission = await parent.submit(tx, {
			type: "input",
			content: text,
			requestId,
			whenBusy: "followUp",
		});
		delete delivery.later;
		return submission;
	}, context);
}

export function reconcileFailedPredecessor(parent: Conversation) {
	return parent.commit(async (tx) => {
		const delivery = await tx.doc(Delivery, parent.id);
		const { item } = delivery;
		if (item?.outcome.status === "pending" && (await tx.submission(item.after))?.status === "unanswered") {
			item.outcome = { status: "cancelled" };
			delete delivery.later;
		}
	}, context);
}

const deliverSummary = defineTask<{ answer: EntryId }, { phase: "append" }, null>({
	name: "nest.probe.deliver-summary",
	version: 1,
	initial: () => ({ phase: "append" }),
	phases: {
		append: async ({ input }, runtime, ctx) => {
			await runtime.commit(async (tx) => {
				const parent = runtime.conversationId;
				const { item } = await tx.doc(Delivery, parent);
				if (item?.outcome.status === "pending") {
					const earlier = await tx.submission(item.after);
					if (earlier?.type === "input" && earlier.status === "done" && earlier.answer === input.answer) {
						const { id, source, from, through } = item;
						const watermark = await tx.doc(Watermark, source);
						const entry = await tx.appendEntry(parent, {
							kind: summaryKind,
							data: { id, source, from, through },
							model: [{ role: "user", content: summaryText, timestamp: runtime.now() }],
						});
						watermark.through = through;
						item.outcome = { status: "delivered", entry: entry.id };
					}
				}
				return { status: "terminal", outcome: { status: "completed", result: null } };
			}, ctx);
		},
	},
	abort: async (_task, runtime, ctx) => {
		await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx);
	},
});

const deliveryExtension = defineExtension({
	name: "nest.probe.merge-delivery",
	tasks: [deliverSummary],
	hooks: [
		hook(GenerationTask, {
			afterRun: ({ answer }) => ({ tasks: [runEndTask(deliverSummary, { answer })] }),
		}),
	],
});
