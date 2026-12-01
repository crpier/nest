// Attach a best-effort checkout change list to each completed Git workspace turn.
import {
	defineDoc,
	defineDocFamily,
	defineEntry,
	defineExtension,
	defineTask,
	GenerationTask,
	hook,
	LiveDoc,
	runEndTask,
} from "@earendil-works/pi-durable";
import type { EntryId, Harness } from "@earendil-works/pi-durable";
import { compareCheckout, sampleCheckout } from "./checkout-snapshot.ts";
import type { ChangedFile, CheckoutSnapshot } from "./checkout-snapshot.ts";
import type { CheckoutLocation } from "./project.ts";
import { sessionRoot, sessionWorkspace } from "./session-catalog.ts";

type Baseline = { first: EntryId; location: CheckoutLocation; sample: CheckoutSnapshot };
type Boundary = { first: EntryId; last: EntryId };
type Observation =
	| { status: "sampled"; files: Array<ChangedFile> }
	| Extract<CheckoutSnapshot, { status: "unavailable" }>;

/** The stored observation distinguishes a sampled empty list from an unavailable sample. */
export const TurnFilesEntry = defineEntry<Boundary & Observation>("nest.turn-files");

/** Point from a turn's visible answer to its observation, which is written after that answer. */
export const TurnFilesByAnswer = defineDocFamily<{ record?: { entry: EntryId; checkout: string } }, null>({
	kind: "nest.turn-files-by-answer",
	version: 1,
	scope: "conversation",
	family: true,
	history: "latest",
	fork: "initial",
	initial: () => ({}),
	checkpointWhen: () => false,
});

const TurnFiles = defineDoc<{ before?: Baseline }>({
	kind: "nest.turn-files-baseline",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({}),
	checkpointWhen: () => false,
});

/** Capture one baseline across tool rounds; persist only the observation, not a patch, in turn history. */
export function createTurnFilesExtension(harness: () => Harness) {
	return defineExtension({
		name: "nest.turn-files",
		tasks: [finishTurnFiles],
		hooks: [
			hook(GenerationTask, {
				beforeRequest: async (_request, api, context) => {
					const branch = api.conversationId;
					const first = (await api.snapshot(LiveDoc, branch, context))?.run?.first;
					if (
						first === undefined ||
						(await api.snapshot(TurnFiles, branch, context))?.before?.first === first
					) {
						return;
					}
					const host = harness();
					const location = await host.commit(async (tx) => {
						const root = await sessionRoot(tx, branch);
						const workspace = root === undefined ? undefined : await sessionWorkspace(tx, root);
						return workspace && { ...workspace };
					}, context);
					if (!location) {
						return;
					}
					const sample = await sampleCheckout(location, context);
					await host.commit(async (tx) => {
						const live = await tx.doc(LiveDoc, branch);
						const state = await tx.doc(TurnFiles, branch);
						if (live.run?.first === first && state.before?.first !== first) {
							state.before = { first, location, sample };
						}
					}, context);
					return undefined;
				},
				afterRun: async ({ first, last }, api, context) => {
					if ((await api.snapshot(TurnFiles, api.conversationId, context))?.before?.first === first) {
						return { tasks: [runEndTask(finishTurnFiles, { first, last })] };
					}
				},
			}),
		],
	});
}

const finishTurnFiles = defineTask<Boundary, { phase: "sample" }, null>({
	name: "nest.finish-turn-files",
	version: 1,
	initial: () => ({ phase: "sample" }),
	phases: {
		sample: async ({ input }, runtime, context) => {
			const branch = runtime.conversationId;
			const baseline = (await runtime.snapshot(TurnFiles, branch, context))?.before;
			if (baseline?.first !== input.first) {
				throw new Error("Completed turn has no matching file baseline");
			}
			const before = baseline.sample;
			let result: Observation;
			if (before.status === "unavailable") {
				result = before;
			} else {
				const after = await sampleCheckout(baseline.location, context);
				result =
					after.status === "sampled"
						? { status: "sampled", files: compareCheckout(before.files, after.files) }
						: after;
			}
			await runtime.commit(async (tx) => {
				const entry = await tx.appendEntry(TurnFilesEntry, branch, { data: { ...input, ...result } });
				const index = await tx.doc(TurnFilesByAnswer, branch, String(input.last), null);
				index.record = { entry: entry.id, checkout: baseline.location.checkout };
				delete (await tx.doc(TurnFiles, branch)).before;
				return { status: "terminal", outcome: { status: "completed", result: null } };
			}, context);
		},
	},
	abort: async (_task, runtime, context) => {
		await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context);
	},
});
