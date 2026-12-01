// Offline settlement proof for one checkout and two branches. The fixture drives reconciliation explicitly.
import assert from "node:assert/strict";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, defineDoc, Harness, LiveDoc, MemoryStorage } from "@earendil-works/pi-durable";
import type { Conversation, ConversationId, Storage, SubmissionId } from "@earendil-works/pi-durable";
import { bashDrainStatus, BashJobs, createBashExtension } from "../../src/bash-jobs.ts";
import {
	BranchRuntime,
	branchRuntimeExtension,
	branchSettings,
	claudeHandoffPolicy,
} from "../../src/branch-runtime.ts";
import { settlementExtension } from "../../src/session-settlement.ts";

export const bashCall = fauxAssistantMessage(
	[
		fauxToolCall("bash", {
			command: String.raw`printf "started\n" >> launches; while [[ -e keepalive && ! -e release ]]; do sleep 0.02; done; printf "finished\n" >> finished`,
		}),
	],
	{ stopReason: "toolUse" },
);

export const Checkout = defineDoc<{
	holder?: ConversationId;
	settlement?: {
		session: ConversationId;
		branches: Array<ConversationId>;
		earlier: Array<SubmissionId>;
		status: "pending" | "cancelled" | "settled";
		later?: { target: ConversationId; text: string; requestId: string };
	};
}>({
	kind: "nest.probe.settlement",
	version: 1,
	scope: "session",
	initial: () => ({}),
	checkpointWhen: () => false,
});

export async function openProbe(
	cwd: string,
	responses: Array<FauxResponseStep>,
	storage: Storage = new MemoryStorage(),
	claudeModel?: string,
) {
	const provider = fauxProvider();
	provider.setResponses(responses);
	const models = createModels();
	models.setProvider(provider.provider);
	const registry = createRegistry();
	registry.install(branchRuntimeExtension);
	registry.install(settlementExtension);
	if (claudeModel) {
		registry.install(claudeHandoffPolicy(claudeModel));
	}
	registry.install(createBashExtension(() => harness, cwd, 25));
	const harness = await Harness.open(
		storage,
		{ models, registry, settings: { ...branchSettings, retry: { enabled: false } } },
		context,
	);
	const root = await harness.root(context, {
		agent: { cwd, model: { provider: "faux", modelId: "faux-1" } },
	});
	harness.resume();
	return { harness, root, branches: new BranchRuntime(harness) };
}

export async function createBranch(root: Conversation) {
	const at = await root.commit((tx) => tx.appendEntry(root.id, { kind: "fixture.fork-point" }), context);
	return root.fork(at.id, { ownership: { kind: "ownerless" } }, context);
}

export function claim(harness: Harness, session: ConversationId) {
	return harness.commit(async (tx) => {
		const checkout = await tx.doc(Checkout);
		if (checkout.holder && checkout.holder !== session) {
			return { status: "conflict", holder: checkout.holder } as const;
		}
		checkout.holder = session;
		return { status: "acquired" } as const;
	}, context);
}

export function requestSettlement(root: Conversation, child: Conversation, earlier: Array<SubmissionId>) {
	return root.commit(async (tx) => {
		const checkout = await tx.doc(Checkout);
		assert.equal(checkout.holder, root.id);
		assert.equal(checkout.settlement, undefined);
		checkout.settlement = { session: root.id, branches: [root.id, child.id], earlier, status: "pending" };
	}, context);
}

export function acceptLaterPrompt(root: Conversation, target: Conversation) {
	return root.commit(async (tx) => {
		const { settlement } = await tx.doc(Checkout);
		assert.ok(settlement?.status === "pending" && settlement.branches.includes(target.id));
		settlement.later = { target: target.id, text: "Later prompt", requestId: "later" };
	}, context);
}

export function advance(harness: Harness) {
	return harness.commit(async (tx) => {
		const checkout = await tx.doc(Checkout);
		const { settlement } = checkout;
		if (settlement?.status !== "pending") {
			return settlement?.status;
		}
		let waiting = false;
		let failed = false;
		let unknownExit = false;
		for (const id of settlement.earlier) {
			const submission = await tx.submission(id);
			assert.ok(submission);
			if (submission.status === "unanswered") {
				failed = true;
			} else if (submission.status !== "done") {
				waiting = true;
			}
		}
		for (const branch of settlement.branches) {
			const live = await tx.doc(LiveDoc, branch);
			if (live.run) {
				waiting = true;
			}
			const { jobs } = await tx.doc(BashJobs, branch);
			for (const id of Object.keys(jobs)) {
				const drain = await bashDrainStatus(tx, branch, id);
				waiting ||= drain === "waiting";
				failed ||= drain === "report-failed";
				unknownExit ||= drain === "interrupted";
			}
		}
		if (failed) {
			return (settlement.status = "cancelled");
		}
		if (unknownExit) {
			return "exit-unknown";
		}
		if (waiting) {
			return "waiting";
		}
		assert.equal(checkout.holder, settlement.session);
		delete checkout.holder;
		return (settlement.status = "settled");
	}, context);
}

export function releaseLaterPrompt(target: Conversation) {
	return target.commit(async (tx) => {
		const checkout = await tx.doc(Checkout);
		const { settlement } = checkout;
		assert.ok(settlement);
		const later = settlement.later;
		if (settlement.status === "pending") {
			return { status: "waiting" } as const;
		}
		if (!later) {
			return { status: "absent" } as const;
		}
		assert.equal(later.target, target.id);
		delete settlement.later;
		if (checkout.holder && checkout.holder !== settlement.session) {
			return { status: "conflict", holder: checkout.holder } as const;
		}
		const id = await target.submit(tx, {
			type: "input",
			content: later.text,
			requestId: later.requestId,
			whenBusy: "followUp",
		});
		checkout.holder = settlement.session;
		return { status: "admitted", id } as const;
	}, context);
}
