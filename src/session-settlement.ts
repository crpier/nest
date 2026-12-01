// Drain work accepted before a session cutoff and release its claim in one commit.
import { awaitWithContext } from "@earendil-works/chord/context";
import type { Context } from "@earendil-works/chord/context";
import { defineExtension, defineTask, InboxDoc, LiveDoc } from "@earendil-works/pi-durable";
import type {
	ConversationId,
	Harness,
	SubmissionId,
	TaskRuntime,
	Tx,
	WatchEnd,
} from "@earendil-works/pi-durable";
import { bashDrainStatus, BashJobs } from "./bash-jobs.ts";
import {
	Admission,
	admissionPredecessors,
	delegateDrainStatus,
	hasPendingAdmission,
	readHeldPrompt,
	resumeAfterSettlement,
} from "./branch-admission.ts";
import { ClaudeInterruptions } from "./branch-claude.ts";
import { readCommand } from "./branch-commands.ts";
import { assertWorkspaceAvailable, CheckoutClaim, releaseCheckout } from "./checkout-claims.ts";
import { Delegate } from "./delegate-reports.ts";
import { sessionMembers, sessionRoot, sessionWorkspace } from "./session-catalog.ts";
import { Settlement } from "./settlement-state.ts";
import type {
	ClaudeSettlementBlocker,
	Predecessors,
	SettlementCutoff,
	SettlementStatus,
} from "./settlement-state.ts";
import { pauseBranchGoal } from "./branch-goal.ts";
import { pauseBranchLoop } from "./branch-loop.ts";

type Runtime = TaskRuntime<string, { phase: "drain" }, null, Record<never, never>>;
type Finished = Exclude<SettlementStatus, { status: "waiting" }>;

export class SettlementRequiresProject extends Error {
	constructor() {
		super("Settlement requires a registered project session");
	}
}

export class SettlementPending extends Error {
	readonly requestId: string;

	constructor(requestId: string) {
		super("A different settlement is still pending for this session");
		this.requestId = requestId;
	}
}

/** Request and inspect durable settlement by session member and request ID. */
export class SessionSettlement {
	readonly #harness: Harness;

	constructor(harness: Harness) {
		this.#harness = harness;
	}

	/** Read checkout ownership and the selected session's current cutoff together. */
	inspect(branch: ConversationId, context: Context) {
		return this.#harness.commit(async (tx) => {
			const { root, location } = await settlementWorkspace(tx, branch);
			const claim = await tx.doc(CheckoutClaim, location.checkout, null);
			const { active, outcomes } = await tx.doc(Settlement, root);
			return {
				session: root,
				checkout: location.checkout,
				holder: claim.holder ?? null,
				removal: claim.removal ?? null,
				settlement: active ? { requestId: active.id, ...outcomes[key(active.id)] } : null,
			};
		}, context);
	}

	/** Start a cutoff or retry the current cutoff after acknowledging an interrupted job. */
	async request(branch: ConversationId, id: string, context: Context): Promise<SettlementStatus> {
		const result = await this.#harness.commit(async (tx) => {
			const { root } = await settlementWorkspace(tx, branch);
			const state = await tx.doc(Settlement, root);
			const existing = state.outcomes[key(id)];
			if (existing && !(await acknowledgedInterruption(tx, existing))) {
				return { ...existing };
			}
			await assertWorkspaceAvailable(tx, root);
			if (state.active && state.active.id !== id) {
				throw new SettlementPending(state.active.id);
			}
			if (!state.active) {
				const earlier = [];
				const claudeInterruptions: Array<ClaudeSettlementBlocker> = [];
				for (const member of await sessionMembers(tx, root)) {
					earlier.push(await capturePredecessors(tx, member));
					for (const handoff of (await tx.doc(ClaudeInterruptions, member)).requests) {
						claudeInterruptions.push({ branch: member, handoff });
					}
					await pauseBranchLoop(tx, member, "settlement");
					await pauseBranchGoal(tx, member, "settlement");
				}
				state.active = { id, earlier, claudeInterruptions };
			} else if (existing?.status === "claude-interrupted") {
				state.active.claudeInterruptions = state.active.claudeInterruptions?.filter(
					({ branch, handoff }) => branch !== existing.branch || handoff !== existing.handoff,
				);
			}
			await tx.createTask(drainSettlement, id, {
				conversationId: root,
				ownership: { kind: "conversation" },
				background: true,
			});
			return (state.outcomes[key(id)] = { status: "waiting" });
		}, context);
		this.#harness.resume();
		return result;
	}

	/** Read a recorded result without starting a worker. */
	async status(branch: ConversationId, id: string, context: Context): Promise<SettlementStatus | undefined> {
		return this.#harness.commit(async (tx) => {
			const { root } = await settlementWorkspace(tx, branch);
			const result = (await tx.doc(Settlement, root)).outcomes[key(id)];
			return result && { ...result };
		}, context);
	}
}

const drainSettlement = defineTask<string, { phase: "drain" }, null>({
	name: "nest.settle-session",
	version: 1,
	initial: () => ({ phase: "drain" }),
	phases: {
		drain: async ({ input }, runtime, context) => {
			try {
				await waitForDrain(input, runtime, context);
			} catch (error) {
				if (runtime.signal.aborted) {
					throw error;
				}
				await runtime.commit(async (tx) => {
					await finish(tx, runtime.conversationId, input, { status: "cancelled", reason: "worker-failed" });
					return { status: "terminal", outcome: { status: "failed", error: { message: String(error) } } };
				}, context);
			}
		},
	},
	abort: async ({ input }, runtime, context) => {
		await runtime.commit(async (tx) => {
			await finish(tx, runtime.conversationId, input, { status: "cancelled", reason: "worker-failed" });
			return { status: "terminal", outcome: { status: "aborted" } };
		}, context);
	},
});

/** Install the worker that resumes cutoffs after reopening the Durable store. */
export const settlementExtension = defineExtension({ name: "nest.settlement", tasks: [drainSettlement] });

async function waitForDrain(id: string, runtime: Runtime, context: Context): Promise<void> {
	const root = runtime.conversationId;
	const watching = new Set<ConversationId>();
	const watches: Array<{ stop(): Promise<WatchEnd> }> = [];
	let changed = Promise.withResolvers<void>();
	function watch(
		handle: { start(advance: () => Promise<void>): void; stop(): Promise<WatchEnd> } | undefined,
	) {
		if (handle) {
			watches.push(handle);
			handle.start(async () => changed.resolve());
		}
	}
	try {
		watch(await runtime.watchDoc(Settlement, root, context));
		while (true) {
			const wake = changed.promise;
			const active = (await runtime.snapshot(Settlement, root, context))?.active;
			for (const { branch } of active?.earlier ?? []) {
				if (watching.has(branch)) {
					continue;
				}
				watching.add(branch);
				watch(await runtime.watchDoc(LiveDoc, branch, context));
				watch(await runtime.watchDoc(InboxDoc, branch, context));
				watch(await runtime.watchDoc(Admission, branch, context));
				watch(await runtime.watchDoc(BashJobs, branch, context));
				watch(await runtime.watchDoc(Delegate, branch, context));
			}
			let done = false;
			await runtime.commit(async (tx) => {
				const state = await tx.doc(Settlement, root);
				if (state.active?.id === id) {
					const outcome = await drained(tx, state.active);
					if (!outcome) {
						return;
					}
					await finish(tx, root, id, outcome);
				}
				done = true;
				return { status: "terminal", outcome: { status: "completed", result: null } };
			}, context);
			if (done) {
				return;
			}
			await awaitWithContext(wake, context);
			changed = Promise.withResolvers<void>();
		}
	} finally {
		await Promise.all(watches.map((handle) => handle.stop()));
	}
}

async function settlementWorkspace(tx: Tx, branch: ConversationId) {
	if (await tx.conversation(branch)) {
		const root = await sessionRoot(tx, branch);
		if (root !== undefined) {
			const location = await sessionWorkspace(tx, root);
			if (location) {
				return { root, location };
			}
		}
	}
	throw new SettlementRequiresProject();
}

function key(id: string): string {
	return `settlement:${id}`;
}

async function capturePredecessors(tx: Tx, branch: ConversationId): Promise<Predecessors> {
	const oldJobs = [];
	for (const id of Object.keys((await tx.doc(BashJobs, branch)).jobs)) {
		const status = await bashDrainStatus(tx, branch, id);
		if (status === "drained" || status === "report-failed") {
			oldJobs.push(id);
		}
	}
	const oldDelegateReports = [];
	for (const id of Object.keys((await tx.doc(Delegate, branch)).reports)) {
		if ((await delegateDrainStatus(tx, branch, id)) !== "waiting") {
			oldDelegateReports.push(id);
		}
	}
	return { ...(await admissionPredecessors(tx, branch)), oldJobs, oldDelegateReports };
}

async function drained(tx: Tx, active: SettlementCutoff): Promise<Finished | undefined> {
	if (active.stopped) {
		return { status: "cancelled", reason: "stopped" };
	}
	const lost = active.claudeInterruptions?.[0];
	let waiting = false;
	// Keep watching earlier work. A failure cancels the cutoff without releasing the claim.
	let interrupted: Finished | undefined = lost ? { status: "claude-interrupted", ...lost } : undefined;
	const failedTurn = { status: "cancelled", reason: "turn-failed" } as const;
	for (const { branch, submitted, held, claude, oldJobs, oldDelegateReports } of active.earlier) {
		for (const id of claude ?? []) {
			const receipt = await readCommand(tx, branch, "claude-code", id);
			if (
				!receipt ||
				receipt.status === "failed" ||
				receipt.status === "cancelled" ||
				(receipt.status === "interrupted" && receipt.reason !== "lost-launcher")
			) {
				return failedTurn;
			}
			waiting ||= receipt.status === "running" || receipt.status === "queued";
		}
		const ids = [...submitted];
		for (const requestId of held) {
			const receipt = await readHeldPrompt(tx, branch, requestId);
			if (receipt?.status === "admitted") {
				ids.push(receipt.id);
			} else if (receipt?.status === "cancelled" && receipt.reason !== "requested") {
				return failedTurn;
			}
		}
		for (const id of ids) {
			const status = await turnStatus(tx, id);
			if (status === "failed") {
				return failedTurn;
			}
			waiting ||= status === "waiting";
		}
		for (const job of Object.keys((await tx.doc(BashJobs, branch)).jobs)) {
			if (oldJobs.includes(job)) {
				continue;
			}
			const status = await bashDrainStatus(tx, branch, job);
			if (status === "report-failed") {
				return failedTurn;
			}
			if (status === "interrupted") {
				interrupted ??= { status: "interrupted", branch, job };
			}
			waiting ||= status === "waiting";
		}
		const { reports, cancellation } = await tx.doc(Delegate, branch);
		waiting ||= cancellation?.status === "draining";
		for (const id of Object.keys(reports)) {
			if (oldDelegateReports?.includes(id)) {
				continue;
			}
			const status = await delegateDrainStatus(tx, branch, id);
			if (status === "report-failed") {
				return failedTurn;
			}
			waiting ||= status === "waiting";
		}
		waiting = (await hasPendingAdmission(tx, branch)) || waiting;
	}
	return waiting ? undefined : (interrupted ?? { status: "settled" });
}

async function acknowledgedInterruption(tx: Tx, status: SettlementStatus): Promise<boolean> {
	if (status.status === "interrupted") {
		return (await bashDrainStatus(tx, status.branch, status.job)) !== "interrupted";
	}
	if (status.status === "claude-interrupted") {
		return !(await tx.doc(ClaudeInterruptions, status.branch)).requests.includes(status.handoff);
	}
	return false;
}

async function turnStatus(tx: Tx, id: SubmissionId): Promise<"failed" | "done" | "waiting"> {
	const submission = await tx.submission(id);
	if (!submission) {
		throw new Error("Missing settlement predecessor");
	}
	if (submission.status === "unanswered") {
		return submission.reason === "aborted" && submission.entry === undefined ? "done" : "failed";
	}
	return submission.status === "done" ? "done" : "waiting";
}

async function finish(tx: Tx, root: ConversationId, id: string, outcome: Finished): Promise<void> {
	const state = await tx.doc(Settlement, root);
	if (state.active?.id !== id) {
		return;
	}
	state.outcomes[key(id)] = outcome;
	if (outcome.status === "interrupted" || outcome.status === "claude-interrupted") {
		return;
	}
	if (outcome.status === "settled") {
		await releaseCheckout(tx, root);
		state.settled = true;
	}
	delete state.active;
	for (const branch of await sessionMembers(tx, root)) {
		await resumeAfterSettlement(tx, branch);
	}
}
