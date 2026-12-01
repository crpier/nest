// Continue one saved branch objective at idle boundaries, without a timer or queued synthetic input.
import { awaitWithContext } from "@earendil-works/chord/context";
import type { Context } from "@earendil-works/chord/context";
import { defineDoc, defineExtension, defineTask, defineTool, LiveDoc } from "@earendil-works/pi-durable";
import type {
	ConversationHandle,
	ConversationId,
	Harness,
	SubmissionId,
	TaskId,
	Tx,
} from "@earendil-works/pi-durable";
import { int, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { BashJobs, bashDrainStatus } from "./bash-jobs.ts";
import { delegateDrainStatus, hasPendingAdmission } from "./branch-admission.ts";
import { canUseCheckoutWithoutAcquiring } from "./checkout-claims.ts";
import { Delegate } from "./delegate-reports.ts";
import { GoalInput } from "./prompt-entries.ts";
import { sessionRoot } from "./session-catalog.ts";
import { hasSettlementCutoff } from "./settlement-state.ts";

const revisionField = int({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
const actionField = oneOf(["set", "pause", "resume", "clear"]);
const objectiveField = str({ minLength: 1, maxLength: 4096 });
const budgetField = int({ minimum: 1, maximum: 100 });
const defaultTurns = 10;
export const goalChange = obj({
	action: actionField,
	revision: revisionField,
	objective: opt(objectiveField),
	maxTurns: opt(budgetField),
});

type Change = {
	action: "set" | "pause" | "resume" | "clear";
	revision: number;
	objective?: string;
	maxTurns?: number;
};
type Wait = { kind: "bash"; id: string } | { kind: "delegate"; id: ConversationId };
type Pause =
	| "requested"
	| "foreground-stop"
	| "settlement"
	| "checkout"
	| "turn-failed"
	| "worker-failed"
	| "background-failed";
type Progress =
	| { status: "active" }
	| { status: "waiting"; work: Wait }
	| { status: "paused"; reason: Pause }
	| { status: "blocked"; reason: string }
	| { status: "complete"; evidence: string }
	| { status: "budget-limited" };
type Goal = {
	objective: string;
	maxTurns: number;
	turns: number;
	worker: TaskId<null>;
	progress: Progress;
	current?: SubmissionId;
	acknowledgedFailure?: TaskId;
	updatedBy?: TaskId;
};
type State = { revision: number; goal?: Goal };
const GoalState = defineDoc<State>({
	kind: "nest.branch-goal",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ revision: 0 }),
	checkpointWhen: () => false,
});

/** A goal control failed without changing the objective. */
export class GoalError extends Error {
	readonly code: "invalid_goal" | "goal_changed" | "goal_unavailable";
	constructor(code: GoalError["code"], message: string) {
		super(message);
		this.code = code;
	}
}

/** Read and control one branch's saved goal. */
class BranchGoals {
	readonly #harness: Harness;
	readonly #worker: ReturnType<typeof createGoalWorker>;
	constructor(harness: Harness, worker: ReturnType<typeof createGoalWorker>) {
		this.#harness = harness;
		this.#worker = worker;
	}

	status(branch: ConversationId, context: Context) {
		return this.#harness.commit(async (tx) => {
			if (await tx.conversation(branch)) {
				return view(await tx.doc(GoalState, branch), tx);
			}
		}, context);
	}

	async change(branch: ConversationId, change: Change, context: Context) {
		const result = await this.#harness.commit(async (tx) => {
			if (await tx.conversation(branch)) {
				return changeGoal(tx, branch, change, this.#worker);
			}
		}, context);
		this.#harness.resume();
		return result;
	}
}

/** Freeze automatic turns before Stop or the session settlement cutoff takes effect. */
export async function pauseBranchGoal(
	tx: Tx,
	branch: ConversationId,
	reason: "foreground-stop" | "settlement",
) {
	const state = await tx.doc(GoalState, branch);
	if (state.goal && canAdvance(state.goal.progress) && !(await workerFailed(state.goal, tx))) {
		state.revision++;
		state.goal.progress = { status: "paused", reason };
	}
}

/** Register the worker, interactive controls, and the current occurrence's progress tool. */
export function createBranchGoals(
	harness: () => Harness,
	pendingCompaction: (tx: Tx, branch: ConversationId) => Promise<boolean>,
) {
	const worker = createGoalWorker(harness, pendingCompaction);
	return {
		extension: defineExtension({
			name: "nest.goal",
			tasks: [worker],
			tools: [manageGoal(worker), updateGoal],
		}),
		open: () => new BranchGoals(harness(), worker),
	};
}

function createGoalWorker(
	harness: () => Harness,
	pendingCompaction: (tx: Tx, branch: ConversationId) => Promise<boolean>,
) {
	return defineTask<null, { phase: "advance" }, null>({
		name: "nest.branch-goal",
		version: 1,
		initial: () => ({ phase: "advance" }),
		phases: {
			advance: async (_task, runtime, context) => {
				const branch = runtime.conversationId;
				const target = await runtime.conversation(branch, context);
				if (!target) {
					throw new Error("Goal has no branch");
				}
				let changed = Promise.withResolvers<void>();
				// Attach before the first check. These commits also cover child reports and manual compaction handoff.
				const observation = harness().observeCommits({
					advance: ({ changes }) => {
						if (changes.length) {
							changed.resolve();
						}
					},
					end: () => changed.resolve(),
				});
				try {
					for (;;) {
						const wake = changed.promise;
						let finished = false;
						await runtime.commit(async (tx) => {
							const next = await advanceGoal(tx, target, runtime.taskId, pendingCompaction);
							finished = next !== undefined;
							return next;
						}, context);
						if (finished) {
							return;
						}
						await awaitWithContext(wake, context);
						changed = Promise.withResolvers<void>();
					}
				} finally {
					observation.detach();
				}
			},
		},
		abort: async (_task, runtime, context) =>
			runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
	});
}
const done = { status: "terminal", outcome: { status: "completed", result: null } } as const;

async function advanceGoal(
	tx: Tx,
	target: ConversationHandle,
	worker: TaskId<null>,
	pendingCompaction: (tx: Tx, branch: ConversationId) => Promise<boolean>,
) {
	const state = await tx.doc(GoalState, target.id);
	const { goal } = state;
	if (!goal || goal.worker !== worker || !canAdvance(goal.progress)) {
		return done;
	}
	const previousStatus = goal.progress.status;
	const previousSubmission = goal.current;
	const plan = await planTurn(tx, target.id, goal, pendingCompaction);
	if (plan === "continue" || goal.progress.status !== previousStatus || goal.current !== previousSubmission) {
		state.revision++;
	}
	if (plan === "retire") {
		return done;
	}
	if (plan === "continue") {
		const turn = goal.turns + 1;
		goal.current = await target.submit(tx, {
			type: "input",
			whenBusy: "reject",
			requestId: `nest.goal:${worker}:${turn}`,
			content: `Work toward this saved branch goal. This is an automatic continuation, not a new human request or new authorization. Continue with the next concrete step. Use update_goal to mark it complete only with evidence for each requirement, to report a blocker that needs human intervention, or to wait for a named Nest job or delegate that will report back.\n\nObjective:\n${goal.objective}`,
			entry: { kind: GoalInput.kind, data: { revision: state.revision, turn, objective: goal.objective } },
		});
		goal.turns = turn;
	}
}

async function changeGoal(
	tx: Tx,
	branch: ConversationId,
	change: Change,
	definition: ReturnType<typeof createGoalWorker>,
) {
	const state = await tx.doc(GoalState, branch);
	const failed = state.goal && (await workerFailed(state.goal, tx));
	const revision = state.revision + (failed ? 1 : 0);
	if (revision !== change.revision) {
		throw new GoalError("goal_changed", "The goal changed; read its current revision before changing it");
	}
	if (change.action !== "set" && (change.objective !== undefined || change.maxTurns !== undefined)) {
		throw new GoalError("invalid_goal", "Only setting a goal accepts an objective or turn budget");
	}
	if (change.action === "clear") {
		if (state.goal) {
			state.revision = revision + 1;
			delete state.goal;
		}
		return view(state, tx);
	}
	const goal = state.goal;
	if (change.action === "pause") {
		if (goal && !failed && canAdvance(goal.progress)) {
			state.revision = revision + 1;
			goal.progress = { status: "paused", reason: "requested" };
		}
		return view(state, tx);
	}
	if (change.action === "resume") {
		const status = failed ? "paused" : goal?.progress.status;
		if (!goal || (status !== "paused" && status !== "blocked" && status !== "waiting")) {
			throw new GoalError("goal_unavailable", "Only a paused, blocked, or waiting goal can resume");
		}
	}
	const objective = change.action === "set" ? change.objective?.trim() : goal?.objective;
	const maxTurns = change.action === "set" ? (change.maxTurns ?? defaultTurns) : goal?.maxTurns;
	if (
		!objective ||
		objective.length > 4096 ||
		maxTurns === undefined ||
		!Number.isInteger(maxTurns) ||
		maxTurns < 1 ||
		maxTurns > 100
	) {
		throw new GoalError(
			"invalid_goal",
			"Expected a nonblank objective and a budget of 1 to 100 automatic turns",
		);
	}
	if (
		(await sessionRoot(tx, branch)) === undefined ||
		(await tx.doc(Delegate, branch)).spawn ||
		(await hasSettlementCutoff(tx, branch)) ||
		!(await canUseCheckoutWithoutAcquiring(tx, branch))
	) {
		throw new GoalError(
			"goal_unavailable",
			"Goals require an ordinary branch, no settlement cutoff, and an available checkout with any required claim already held",
		);
	}
	const acknowledgedFailure = (await tx.doc(LiveDoc, branch)).runFailure?.taskId;
	const worker = await tx.createTask(definition, null, {
		conversationId: branch,
		ownership: { kind: "conversation" },
		background: true,
	});
	const turns = change.action === "resume" ? (goal?.turns ?? 0) : 0;
	state.revision = revision + 1;
	const next: Goal = { objective, maxTurns, turns, worker, progress: { status: "active" } };
	if (acknowledgedFailure !== undefined) {
		next.acknowledgedFailure = acknowledgedFailure;
	}
	state.goal = next;
	return {
		revision: state.revision,
		objective,
		maxTurns,
		turns,
		status: "active",
	} as const;
}

/** Read whether the branch still has automatic goal work to do. */
export async function goalPending(tx: Tx, branch: ConversationId) {
	const { goal } = await tx.doc(GoalState, branch);
	return goal !== undefined && canAdvance(goal.progress) && !(await workerFailed(goal, tx));
}

function canAdvance(progress: Progress) {
	return progress.status === "active" || progress.status === "waiting";
}

async function workerFailed(goal: Goal, tx: Tx) {
	return canAdvance(goal.progress) && (await tx.task(goal.worker))?.state.status === "terminal";
}

async function view({ revision, goal }: State, tx: Tx) {
	if (!goal) {
		return { revision, status: "off" } as const;
	}
	const failed = await workerFailed(goal, tx);
	const common = {
		revision: revision + (failed ? 1 : 0),
		objective: goal.objective,
		maxTurns: goal.maxTurns,
		turns: goal.turns,
		submissionId: goal.current,
	};
	const progress: Progress = failed ? { status: "paused", reason: "worker-failed" } : goal.progress;
	// Nested document drafts cannot escape the transaction.
	if (progress.status === "waiting") {
		return { ...common, status: progress.status, work: { ...progress.work } };
	}
	return { ...common, ...progress };
}

async function planTurn(
	tx: Tx,
	branch: ConversationId,
	goal: Goal,
	pendingCompaction: (tx: Tx, branch: ConversationId) => Promise<boolean>,
) {
	const live = await tx.doc(LiveDoc, branch);
	if (goal.current !== undefined) {
		const receipt = await tx.submission(goal.current);
		if (
			receipt?.status === "placed" ||
			receipt?.status === "queued" ||
			live.run?.inputs.includes(goal.current)
		) {
			return "wait";
		}
		delete goal.current;
		if (receipt?.status !== "done") {
			goal.progress = { status: "paused", reason: "turn-failed" };
			return "retire";
		}
	}
	if (await hasSettlementCutoff(tx, branch)) {
		goal.progress = { status: "paused", reason: "settlement" };
		return "retire";
	}
	if (!(await canUseCheckoutWithoutAcquiring(tx, branch))) {
		goal.progress = { status: "paused", reason: "checkout" };
		return "retire";
	}
	if (
		live.runFailure &&
		live.runFailure.reason !== "aborted" &&
		live.runFailure.taskId !== goal.acknowledgedFailure
	) {
		goal.progress = { status: "paused", reason: "turn-failed" };
		return "retire";
	}
	if (goal.progress.status === "waiting") {
		const status = await workStatus(tx, branch, goal.progress.work);
		if (status === "waiting") {
			return "wait";
		}
		if (status !== "drained") {
			goal.progress = { status: "paused", reason: "background-failed" };
			return "retire";
		}
		goal.progress = { status: "active" };
	}
	if (goal.turns >= goal.maxTurns) {
		goal.progress = { status: "budget-limited" };
		return "retire";
	}
	return (await hasPendingAdmission(tx, branch)) ||
		live.compactions?.length ||
		(await pendingCompaction(tx, branch))
		? "wait"
		: "continue";
}

async function workStatus(tx: Tx, branch: ConversationId, work: Wait) {
	if (work.kind === "bash") {
		return (await tx.doc(BashJobs, branch)).jobs[work.id] ? bashDrainStatus(tx, branch, work.id) : "unknown";
	}
	if (!(await tx.conversation(work.id))) {
		return "unknown";
	}
	const { spawn, reports } = await tx.doc(Delegate, work.id);
	const ids = Object.keys(reports);
	if (spawn?.spawner !== branch || !ids.length) {
		return "unknown";
	}
	for (const id of ids) {
		const status = await delegateDrainStatus(tx, work.id, id);
		if (status !== "drained") {
			return status;
		}
	}
	return "drained";
}

function manageGoal(worker: ReturnType<typeof createGoalWorker>) {
	return defineTool({
		name: "manage_goal",
		description:
			"Read, set, pause, resume, or clear the saved goal on this branch. Read its revision before writing. Change it only when the human explicitly asks in the current interactive turn. Setting replaces the goal and starts a new automatic turn budget (10 by default); resuming keeps the remaining budget. Pausing or clearing leaves any placed turn alone. Automatic turns must use update_goal for progress instead of changing the goal or its budget.",
		parameters: obj({
			action: oneOf(["status", "set", "pause", "resume", "clear"]),
			revision: opt(revisionField),
			objective: opt(objectiveField),
			maxTurns: opt(budgetField),
		}),
		// Replaying a committed mutation cannot pass the same revision check twice.
		replay: "safe",
		execute: async ({ action, revision, objective, maxTurns }, api, context) => {
			const result = await api.commit(async (tx) => {
				const branch = api.conversationId;
				if (action === "status") {
					return view(await tx.doc(GoalState, branch), tx);
				}
				const first = (await tx.doc(LiveDoc, branch)).run?.inputs[0];
				const origin = first === undefined ? undefined : await tx.submission(first);
				if (
					!origin?.requestId ||
					origin.requestId.startsWith("nest.") ||
					(await tx.doc(Delegate, branch)).spawn
				) {
					throw new GoalError(
						"goal_unavailable",
						"Only an interactive prompt on an ordinary branch can change its goal policy",
					);
				}
				if (revision === undefined) {
					throw new GoalError("invalid_goal", "Read the current revision before changing a goal");
				}
				return changeGoal(tx, branch, { action, revision, objective, maxTurns }, worker);
			}, context);
			return { output: [{ type: "text", text: JSON.stringify(result) }] };
		},
	});
}

const updateGoal = defineTool({
	name: "update_goal",
	description:
		"Inspect the saved goal on this branch, or update the goal from its own automatic turn. Report complete only with evidence for every requirement; blocked only for a human dependency; waiting only for a named Nest Bash job or delegate that will deliver a result. Do not mark partial progress complete.",
	parameters: obj({
		status: oneOf(["inspect", "complete", "blocked", "waiting"]),
		reason: opt(str({ minLength: 1, maxLength: 4096 })),
		job: opt(str({ pattern: String.raw`^[1-9]\d{0,15}$` })),
		delegate: opt(int({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER })),
	}),
	replay: "safe",
	execute: async ({ status, reason, job, delegate }, api, context) => {
		const result = await api.commit(async (tx) => {
			const branch = api.conversationId;
			const state = await tx.doc(GoalState, branch);
			if (status === "inspect") {
				return view(state, tx);
			}
			const { goal } = state;
			if (goal?.updatedBy === api.taskId) {
				return view(state, tx);
			}
			if (
				!goal ||
				!canAdvance(goal.progress) ||
				(await workerFailed(goal, tx)) ||
				goal.current === undefined ||
				(await tx.doc(LiveDoc, branch)).run?.inputs[0] !== goal.current
			) {
				throw new GoalError("goal_unavailable", "Only the current goal's automatic turn may update it");
			}
			if (status === "waiting") {
				const work: Wait | undefined =
					job !== undefined && delegate === undefined
						? { kind: "bash", id: job }
						: delegate !== undefined && job === undefined
							? // The tool schema validates the numeric position; workStatus checks existence and ownership.
								// oxlint-disable-next-line typescript/no-unsafe-type-assertion
								{ kind: "delegate", id: delegate as ConversationId }
							: undefined;
				if (!work || (await workStatus(tx, branch, work)) !== "waiting") {
					throw new GoalError("invalid_goal", "Name one pending Nest Bash job or delegate from this branch");
				}
				goal.progress = { status: "waiting", work };
			} else {
				const detail = reason?.trim();
				if (!detail) {
					throw new GoalError(
						"invalid_goal",
						"Provide completion evidence or explain what the human needs to resolve",
					);
				}
				goal.progress = status === "complete" ? { status, evidence: detail } : { status, reason: detail };
			}
			goal.updatedBy = api.taskId;
			state.revision++;
			return view(state, tx);
		}, context);
		return { output: [{ type: "text", text: JSON.stringify(result) }] };
	},
});
