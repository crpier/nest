// Project registered session roots and their activity without selecting or waking a conversation.
import type { Context } from "@earendil-works/chord/context";
import { InboxDoc, LiveDoc } from "@earendil-works/pi-durable";
import type { ConversationId, Harness, Tx } from "@earendil-works/pi-durable";
import { BashJobs } from "./bash-jobs.ts";
import { Admission } from "./branch-admission.ts";
import { goalPending } from "./branch-goal.ts";
import { loopPending } from "./branch-loop.ts";
import { branchCompletion } from "./branch-runtime.ts";
import { Delegate } from "./delegate-reports.ts";
import { sessionMembers } from "./session-catalog.ts";
import type { SessionCatalog } from "./session-catalog.ts";
import { Settlement } from "./settlement-state.ts";

/** Read every registered session, including sessions whose checkout no longer exists. */
export async function sessionIndex(harness: Harness, catalog: SessionCatalog, context: Context) {
	const sessions: Array<
		Awaited<ReturnType<typeof sessionActivity>> & {
			id: ConversationId;
			title?: string;
			checkout?: string;
			project?: string;
		}
	> = [];
	const now = Date.now();
	for await (const roots of catalog.roots(context)) {
		const page = await harness.commit(async (tx) => {
			const items = [];
			for (const root of roots) {
				items.push({ ...root, ...(await sessionActivity(tx, root.id, now)) });
			}
			return items;
		}, context);
		sessions.push(...page);
	}
	return { now, sessions };
}

async function sessionActivity(tx: Tx, root: ConversationId, now: number) {
	const members = await sessionMembers(tx, root);
	const settlement = await tx.doc(Settlement, root);
	let working = false;
	let waiting = !!settlement.active;
	let failedAfter = 0;
	let completion: Awaited<ReturnType<typeof branchCompletion>>;
	for (const branch of members) {
		const live = await tx.doc(LiveDoc, branch);
		const deferred = !!(live.generation?.retry || live.generation?.deferred);
		working ||= (!!live.run && !deferred) || !!live.compactions?.length;
		waiting ||= deferred || (await branchWaiting(tx, branch, now));
		const finished = await branchCompletion(tx, branch);
		if (finished && (!completion || finished.entry > completion.entry)) {
			completion = finished;
		}
		failedAfter = Math.max(failedAfter, live.runFailure?.first ?? 0);
	}
	return {
		members,
		settled: settlement.settled === true,
		activity: working ? ("working" as const) : waiting ? ("waiting" as const) : ("idle" as const),
		completion: completion && completion.entry > failedAfter ? completion : undefined,
	};
}

async function branchWaiting(tx: Tx, branch: ConversationId, now: number) {
	return (
		(await tx.doc(InboxDoc, branch)).items.length > 0 ||
		(await tx.doc(Admission, branch)).pending.length > 0 ||
		Object.values((await tx.doc(BashJobs, branch)).jobs).some(({ state }) => state === "running") ||
		Object.values((await tx.doc(Delegate, branch)).reports).some(({ status }) => status === "waiting") ||
		(await goalPending(tx, branch)) ||
		(await loopPending(tx, branch, now))
	);
}
