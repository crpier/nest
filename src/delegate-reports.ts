// Follow durable delegate submissions and return their results without inheriting client lifetime.
import { awaitWithContext } from "@earendil-works/chord/context";
import type { Context } from "@earendil-works/chord/context";
import { defineDoc, defineTask, InboxDoc, LiveDoc } from "@earendil-works/pi-durable";
import type {
	ConversationHandle,
	ConversationId,
	EntryRecord,
	SubmissionId,
	TaskId,
	Tx,
} from "@earendil-works/pi-durable";
import type { SpawnLink } from "./session-catalog.ts";

type Report = { status: "waiting" } | { status: "routed"; requestId: string } | { status: "passive" };
export type DelegateCancellation = { status: "draining"; task: TaskId<null> } | { status: "cancelled" };
type Input = { spawner: ConversationId; submission: SubmissionId };
type Deliver = (
	tx: Tx,
	parent: ConversationHandle,
	notice: { requestId: string; text: string },
) => Promise<"routed" | "passive">;

/** This delegate no longer accepts prompts or descendants once cancellation is recorded. */
export class DelegateCancelled extends Error {
	constructor() {
		super("Subagent was cancelled");
	}
}

/** Store spawn provenance and reports whose turns may still be pending on the spawner. */
export const Delegate = defineDoc<{
	spawn?: SpawnLink;
	reports: Record<string, Report>;
	cancellation?: DelegateCancellation;
}>({
	kind: "nest.delegate",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ reports: {} }),
	checkpointWhen: () => false,
});

/** Identify a legacy user-role report using the delegate ledger and the exact placed submission. */
export async function isLegacyDelegateReport(tx: Tx, entry: EntryRecord, text: string): Promise<boolean> {
	const match = /^\[Subagent (\d+)\] /u.exec(text);
	if (!match) {
		return false;
	}
	const id = Number(match[1]);
	if (!Number.isSafeInteger(id) || id < 1) {
		return false;
	}
	// The prefix only selects a ledger; Durable checks that the conversation actually exists.
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion
	const child = id as ConversationId;
	if (!(await tx.conversation(child))) {
		return false;
	}
	const { spawn, reports } = await tx.doc(Delegate, child);
	if (spawn?.spawner !== entry.conversationId) {
		return false;
	}
	for (const [source, report] of Object.entries(reports)) {
		if (
			report.status !== "routed" ||
			(await tx.submissionByRequest(entry.conversationId, report.requestId))?.entry !== entry.id
		) {
			continue;
		}
		// An older embedded caller could have reserved the same ID before the report was routed.
		if (source === "cancellation") {
			return text === `[Subagent ${child}] Subagent cancelled.`;
		}
		// The ledger key was written from a Durable submission ID; lookup checks that it still exists.
		// oxlint-disable-next-line typescript/no-unsafe-type-assertion
		const notice = await describeOutcome(tx, child, Number(source) as SubmissionId);
		return notice?.requestId === report.requestId && notice.text === text;
	}
	return false;
}

/** Build the worker with Nest's admission function, so a result respects the spawner's queue. */
export function createDelegateReportTask(deliver: Deliver) {
	return defineTask<Input, { phase: "await-turn" }, null>({
		name: "nest.report-delegate-turn",
		version: 1,
		initial: () => ({ phase: "await-turn" }),
		phases: {
			"await-turn": async ({ input }, runtime, context) => {
				const child = runtime.conversationId;
				const parent = await runtime.conversation(input.spawner, context);
				if (!parent) {
					throw new Error("Delegate lost its spawning conversation");
				}
				const live = await runtime.watchDoc(LiveDoc, child, context);
				const inbox = await runtime.watchDoc(InboxDoc, child, context);
				let changed = Promise.withResolvers<void>();
				try {
					live?.start(async () => changed.resolve());
					inbox?.start(async () => changed.resolve());
					while (true) {
						const wake = changed.promise;
						let terminal = false;
						await runtime.commit(async (tx) => {
							const notice = await describeOutcome(tx, child, input.submission);
							if (!notice) {
								return;
							}
							const state = await tx.doc(Delegate, child);
							const route = state.cancellation ? "passive" : await deliver(tx, parent, notice);
							state.reports[input.submission] =
								route === "passive"
									? { status: "passive" }
									: { status: "routed", requestId: notice.requestId };
							terminal = true;
							return { status: "terminal", outcome: { status: "completed", result: null } };
						}, context);
						if (terminal) {
							return;
						}
						await awaitWithContext(wake, context);
						changed = Promise.withResolvers<void>();
					}
				} finally {
					await Promise.all([live?.stop(), inbox?.stop()]);
				}
			},
		},
		abort: async ({ input }, runtime, context: Context) => {
			await runtime.commit(async (tx) => {
				delete (await tx.doc(Delegate, runtime.conversationId)).reports[input.submission];
				return { status: "terminal", outcome: { status: "aborted" } };
			}, context);
		},
	});
}

async function describeOutcome(tx: Tx, child: ConversationId, id: SubmissionId) {
	const input = await tx.submission(id);
	if (input?.status === "unanswered") {
		return {
			requestId: `nest.delegate:${child}:unanswered:${id}`,
			text: `[Subagent ${child}] Turn ended without an answer (${input.reason}).`,
		};
	}
	if (input?.status !== "done" || input.type !== "input") {
		return undefined;
	}
	const answer = await tx.entry(input.answer);
	const text = answer?.model
		?.flatMap((message) =>
			message.role === "assistant"
				? message.content.flatMap((part) => (part.type === "text" ? [part.text] : []))
				: [],
		)
		.join("\n");
	// Several steering submissions can share one answer. Give that answer one delivery key.
	return {
		requestId: `nest.delegate:${child}:answer:${input.answer}`,
		text: `[Subagent ${child}] ${text || "Turn completed without a text answer."}`,
	};
}
