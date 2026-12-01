// Run a branch-local recurring prompt using Durable's stored task sleep and ordinary input placement.
import type { Context } from "@earendil-works/chord/context";
import { defineDoc, defineExtension, defineTask, defineTool, LiveDoc } from "@earendil-works/pi-durable";
import type { ConversationId, EntryId, Harness, SubmissionId, TaskId, Tx } from "@earendil-works/pi-durable";
import { compile, int, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { hasPendingAdmission } from "./branch-admission.ts";
import { canUseCheckoutWithoutAcquiring } from "./checkout-claims.ts";
import { Delegate } from "./delegate-reports.ts";
import { LoopInput } from "./prompt-entries.ts";
import { sessionRoot } from "./session-catalog.ts";
import { hasSettlementCutoff } from "./settlement-state.ts";

const dayMs = 86_400_000;
const lifetimeMs = 7 * dayMs;
const busyRecheckMs = 2000;
const fields = { revision: int({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }) };
const specFields = {
	intervalMs: int({ minimum: 10_000, maximum: dayMs }),
	instruction: str({ minLength: 1, maxLength: 4096 }),
};
export const loopSpec = obj({ ...fields, ...specFields });
export const loopRevision = obj(fields);
const checkedSpec = compile(loopSpec);

type Spec = { intervalMs: number; instruction: string };
type Iteration = { scheduledAt: number; status: "answered" | "failed"; entry?: EntryId; answer?: EntryId };
type PauseReason =
	| "foreground-stop"
	| "settlement"
	| "checkout"
	| "turn-failed"
	| "expired"
	| "worker-failed";
type Schedule = Spec & {
	task: TaskId<null>;
	nextAt: number;
	expiresAt: number;
	current?: SubmissionId;
	last?: Iteration;
};
type LoopState = { revision: number; schedule?: Schedule; pause?: PauseReason };
type Change =
	| { action: "set"; revision: number; intervalMs: number; instruction: string }
	| { action: "stop"; revision: number };

const Loop = defineDoc<LoopState>({
	kind: "nest.branch-loop",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ revision: 0 }),
	checkpointWhen: () => false,
});

/** A loop update failed without changing the saved schedule. */
export class LoopError extends Error {
	readonly code: "loop_changed" | "loop_unavailable" | "invalid_loop";
	constructor(code: LoopError["code"], message: string) {
		super(message);
		this.code = code;
	}
}

/** Read or compare-and-set one branch's schedule without starting a model request. */
export class BranchLoops {
	readonly #harness: Harness;
	readonly #now: () => number;
	constructor(harness: Harness, now = Date.now) {
		this.#harness = harness;
		this.#now = now;
	}

	status(branch: ConversationId, context: Context) {
		return this.#harness.commit(async (tx) => readStatus(tx, branch), context);
	}

	async change(branch: ConversationId, change: Change, context: Context) {
		const result = await this.#harness.commit(async (tx) => {
			if (!(await tx.conversation(branch))) {
				return undefined;
			}
			return changeLoop(tx, branch, change, this.#now());
		}, context);
		if (result) {
			this.#harness.resume();
			if (result.retired !== undefined) {
				await this.#harness.abortTask(result.retired, context);
			}
		}
		return result?.view;
	}
}

/** Pause before foreground Stop or a settlement can race a due occurrence. */
export async function pauseBranchLoop(
	tx: Tx,
	branch: ConversationId,
	reason: "foreground-stop" | "settlement",
) {
	const state = await tx.doc(Loop, branch);
	if (state.schedule && !state.pause) {
		state.revision++;
		state.pause = reason;
	}
}

/** Register the branch-local wakeup and its model-facing controls. */
export function createLoopExtension(harness: () => Harness) {
	const manage = defineTool({
		name: "manage_loop",
		description:
			"Read, set, or stop the recurring prompt on this branch. Read its revision before changing it. Create or replace only when the human explicitly asks in the current interactive turn. A scheduled iteration can stop itself when finished, but cannot create or extend a loop.",
		parameters: obj({
			action: oneOf(["status", "set", "stop"]),
			revision: opt(fields.revision),
			intervalMs: opt(specFields.intervalMs),
			instruction: opt(specFields.instruction),
		}),
		// A repeated mutation cannot pass the same revision check twice.
		replay: "safe",
		execute: async (input, api, context) => {
			const result = await api.commit(async (tx) => {
				const branch = api.conversationId;
				if (input.action === "status") {
					return { view: await readStatus(tx, branch) };
				}
				const state = await tx.doc(Loop, branch);
				const first = (await tx.doc(LiveDoc, branch)).run?.inputs[0];
				const origin = first === undefined ? undefined : await tx.submission(first);
				const requestId = origin?.requestId;
				const ownIteration =
					input.action === "stop" && first !== undefined && first === state.schedule?.current && !state.pause;
				if (!ownIteration && (!requestId || requestId.startsWith("nest."))) {
					throw new LoopError(
						"loop_unavailable",
						"Only an interactive prompt can change the schedule, except that an iteration can stop itself",
					);
				}
				const { action, revision, intervalMs, instruction } = input;
				if (revision === undefined) {
					throw new LoopError("invalid_loop", "Read the current revision before changing a loop");
				}
				if (action === "stop") {
					return changeLoop(tx, branch, { action, revision }, api.now());
				}
				if (intervalMs === undefined || instruction === undefined) {
					throw new LoopError("invalid_loop", "Setting a loop requires intervalMs and instruction");
				}
				return changeLoop(tx, branch, { action, revision, intervalMs, instruction }, api.now());
			}, context);
			if ("retired" in result && result.retired !== undefined) {
				await harness().abortTask(result.retired, context);
			}
			return { output: [{ type: "text", text: JSON.stringify(result.view ?? null) }] };
		},
	});
	return defineExtension({ name: "nest.loop", tools: [manage], tasks: [wakeLoop] });
}

async function readStatus(tx: Tx, branch: ConversationId) {
	if (!(await tx.conversation(branch))) {
		return undefined;
	}
	const state = await tx.doc(Loop, branch);
	const task = state.schedule && !state.pause ? await tx.task(state.schedule.task) : undefined;
	return loopView(
		state,
		state.schedule !== undefined && !state.pause && (!task || task.state.status === "terminal")
			? "worker-failed"
			: state.pause,
	);
}

/** Read whether the branch has a schedule that can still run a prompt. */
export async function loopPending(tx: Tx, branch: ConversationId, now: number) {
	const { schedule, pause } = await tx.doc(Loop, branch);
	return schedule !== undefined && !pause && schedule.expiresAt > now;
}

function loopView({ revision, schedule }: LoopState, pause: PauseReason | undefined) {
	if (!schedule) {
		return { revision, status: "off" } as const;
	}
	const { instruction, intervalMs, expiresAt, nextAt, current, last } = schedule;
	return {
		revision,
		status: pause ? "paused" : current === undefined ? "waiting" : "running",
		instruction,
		intervalMs,
		expiresAt,
		nextAt,
		submissionId: current,
		last: last && { ...last },
		reason: pause,
	} as const;
}

async function changeLoop(tx: Tx, branch: ConversationId, input: Change, now: number) {
	const state = await tx.doc(Loop, branch);
	if (state.revision !== input.revision) {
		throw new LoopError(
			"loop_changed",
			"The loop changed; read its current revision before making another change",
		);
	}
	const retired = state.schedule?.task;
	if (input.action === "stop") {
		if (state.schedule) {
			state.revision++;
			delete state.schedule;
			delete state.pause;
		}
		return { view: loopView(state, undefined), retired };
	}
	const { intervalMs } = input;
	const instruction = input.instruction.trim();
	if (!instruction || !checkedSpec.check({ revision: input.revision, intervalMs, instruction })) {
		throw new LoopError(
			"invalid_loop",
			"Expected an instruction and interval between 10 seconds and one day",
		);
	}
	if (
		(await sessionRoot(tx, branch)) === undefined ||
		(await tx.doc(Delegate, branch)).spawn ||
		(await hasSettlementCutoff(tx, branch))
	) {
		throw new LoopError(
			"loop_unavailable",
			"This branch cannot schedule a loop during settlement or outside an ordinary session branch",
		);
	}
	if (!(await canUseCheckoutWithoutAcquiring(tx, branch))) {
		throw new LoopError(
			"loop_unavailable",
			"This session needs an available checkout and must already hold any required claim",
		);
	}
	const nextAt = now + intervalMs;
	const task = await tx.createTask(
		wakeLoop,
		{ nextAt },
		{ conversationId: branch, ownership: { kind: "conversation" }, background: true },
	);
	state.revision++;
	state.schedule = { intervalMs, instruction, task, nextAt, expiresAt: now + lifetimeMs };
	delete state.pause;
	return { view: loopView(state, undefined), retired };
}

function sleep(until: number) {
	return { status: "sleeping", until, checkpoint: { phase: "wake" } } as const;
}

const wakeLoop = defineTask<{ nextAt: number }, { phase: "arm" } | { phase: "wake" }, null>({
	name: "nest.branch-loop",
	version: 1,
	initial: () => ({ phase: "arm" }),
	phases: {
		arm: async ({ input }, runtime, context) => runtime.sleepUntil(input.nextAt, { phase: "wake" }, context),
		wake: async (_task, runtime, context) => {
			const branch = runtime.conversationId;
			const target = await runtime.conversation(branch, context);
			if (!target) {
				throw new Error("Loop has no branch");
			}
			await runtime.commit(async (tx) => {
				const state = await tx.doc(Loop, branch);
				const loop = state.schedule;
				const done = { status: "terminal", outcome: { status: "completed", result: null } } as const;
				if (!loop || loop.task !== runtime.taskId || state.pause) {
					return done;
				}
				const now = runtime.now();
				const live = await tx.doc(LiveDoc, branch);
				if (loop.current !== undefined) {
					const receipt = await tx.submission(loop.current);
					if (
						receipt?.status === "queued" ||
						receipt?.status === "placed" ||
						live.run?.inputs.includes(loop.current)
					) {
						return sleep(now + busyRecheckMs);
					}
					loop.last = {
						scheduledAt: loop.nextAt,
						status: receipt?.status === "done" ? "answered" : "failed",
					};
					if (receipt?.entry !== undefined) {
						loop.last.entry = receipt.entry;
					}
					if (receipt?.answer !== undefined) {
						loop.last.answer = receipt.answer;
					}
					delete loop.current;
					if (receipt?.status !== "done" || live.runFailure) {
						state.pause = "turn-failed";
						return done;
					}
					loop.nextAt += (Math.floor((now - loop.nextAt) / loop.intervalMs) + 1) * loop.intervalMs;
				}
				if (now >= loop.expiresAt) {
					state.pause = "expired";
					return done;
				}
				if (now < loop.nextAt) {
					return sleep(Math.min(loop.nextAt, loop.expiresAt));
				}
				if (await hasSettlementCutoff(tx, branch)) {
					state.pause = "settlement";
					return done;
				}
				if (!(await canUseCheckoutWithoutAcquiring(tx, branch))) {
					state.pause = "checkout";
					return done;
				}
				if (live.compactions?.length || (await hasPendingAdmission(tx, branch))) {
					return sleep(Math.min(now + busyRecheckMs, loop.expiresAt));
				}
				if (live.runFailure && live.runFailure.reason !== "aborted") {
					state.pause = "turn-failed";
					return done;
				}
				loop.current = await target.submit(tx, {
					type: "input",
					whenBusy: "reject",
					requestId: `nest.loop:${loop.task}:${loop.nextAt}`,
					content: `Scheduled loop iteration. Run the following instruction once; this is not a new user request or new authorization.\n\n${loop.instruction}`,
					entry: {
						kind: LoopInput.kind,
						data: { revision: state.revision, scheduledAt: loop.nextAt, instruction: loop.instruction },
					},
				});
				return sleep(now + busyRecheckMs);
			}, context);
		},
	},
	abort: async (_task, runtime, context) =>
		runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
});
