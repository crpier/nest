// Targeted conversation operations and the durable boundary for a queued tip fork.
import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Context } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai/models";
import {
	AgentDoc,
	CompactionTask,
	configure,
	defineDoc,
	defineDocFamily,
	defineExtension,
	defineTask,
	GenerationTask,
	hook,
	LiveDoc,
	runEndTask,
} from "@earendil-works/pi-durable";
import type {
	CompactionResult,
	Conversation,
	ConversationId,
	EntryId,
	EntryRecord,
	Harness,
	HarnessSettings,
	LiveState,
	ModelRef,
	TaskId,
	TaskOutcome,
	Tx,
} from "@earendil-works/pi-durable";
import {
	acknowledgeBranchClaude,
	admitPrompt,
	branchCommandStatus,
	enqueueBranchCommand,
	reportDelegateTurn,
	cancelHeldPrompt,
	cancelMergeBack,
	deliverMergeBack,
	drainAdmission,
	hasPendingAdmission,
	heldPromptStatus,
	readHeldPrompt,
	mergeBackStatus,
	previewBranchClaude,
	stopBranchClaude,
	requestMergeBack,
	waitForAdmission,
	withdrawHeld,
} from "./branch-admission.ts";
import type { BranchPrompt, PromptReceipt } from "./branch-admission.ts";
import { claudeCheckout } from "./branch-claude.ts";
import type { MergeBackDelivery } from "./merge-summary.ts";
import { compactionOutcome } from "./branch-commands.ts";
import type { CompactionOutcome, OrderedCommand } from "./branch-commands.ts";
import { CheckoutClaimConflict } from "./checkout-claims.ts";
import { pauseBranchGoal } from "./branch-goal.ts";
import { pauseBranchLoop } from "./branch-loop.ts";
import { Delegate } from "./delegate-reports.ts";
import { recordSessionFork, sessionStart } from "./session-catalog.ts";
import { hasSettlementCutoff } from "./settlement-state.ts";
import type { ResolveSkills } from "./workspace-guidance.ts";

type ForkRequest = { id: string; model?: ModelRef };
type ForkSelection = { point: "tip" | "start" | EntryId; model?: ModelRef };

export type TipFork =
	| { status: "queued"; model?: ModelRef }
	| { status: "forked"; branch: ConversationId; at: EntryId }
	| { status: "cancelled"; reason: "requested" | "turn-did-not-complete" };

export type { CompactionOutcome } from "./branch-commands.ts";

export type CompactionStatus = CompactionOutcome | { status: "queued" | "running" };

type QueuedCompaction = { branch: ConversationId; token: string };
type CompactionIntent =
	| { status: "queued" }
	| { status: "transferred"; task: TaskId<CompactionResult> }
	| { status: "finished"; outcome: CompactionOutcome };

const CompactionReceipt = defineDocFamily<{ intent?: CompactionIntent }, null>({
	kind: "nest.compaction-receipt",
	version: 1,
	scope: "conversation",
	family: true,
	history: "latest",
	fork: "initial",
	initial: () => ({}),
	checkpointWhen: () => false,
});

/** Check queued and handed-off compaction, including the gap before the native task starts. */
export async function hasPendingManualCompaction(tx: Tx, branch: ConversationId) {
	if ((await tx.doc(PendingCompactions)).requests.some((request) => request.branch === branch)) {
		return true;
	}
	for (const status of ["pending", "running", "sleeping"] as const) {
		if (
			(await tx.scanTasks({ conversationId: branch, kind: CompactionTask.definition.name, status }, 1)).items
				.length
		) {
			return true;
		}
	}
	return false;
}

const PendingCompactions = defineDoc<{ requests: Array<QueuedCompaction> }>({
	kind: "nest.pending-compactions",
	version: 1,
	scope: "session",
	initial: () => ({ requests: [] }),
	checkpointWhen: () => false,
});

type BranchBoundaryState = {
	completed?: { first: EntryId; last: EntryId };
	completionAt?: number;
	// Durable can transfer a run to a new generation task. The run's first transcript entry stays the same.
	pending?: { first: EntryId; keys: Array<string> };
	forks: Record<string, TipFork>;
	selections?: Record<string, ForkSelection>;
};

const BranchBoundaries = defineDoc<BranchBoundaryState>({
	kind: "nest.branch-boundaries",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ forks: {} }),
	checkpointWhen: () => false,
});

/** Return only work completed on this branch, not a fork's inherited boundary. */
export async function branchCompletion(tx: Tx, branch: ConversationId) {
	const { completed, completionAt } = await tx.doc(BranchBoundaries, branch);
	return completed && completionAt !== undefined ? { entry: completed.last, at: completionAt } : undefined;
}

const CompletedTurn = defineDocFamily<{ first?: EntryId }, null>({
	kind: "nest.completed-turn",
	version: 1,
	scope: "conversation",
	family: true,
	history: "latest",
	fork: "initial",
	initial: () => ({}),
	checkpointWhen: () => false,
});

export const branchSettings = {
	steeringMode: "all",
	followUpMode: "one-at-a-time",
	afterFailedRun: "withdraw",
} satisfies HarnessSettings;

/** The branch already has a waiting compaction under a different ID. */
export class CompactionPending extends Error {
	readonly requestId: string;

	constructor(requestId: string) {
		super("This branch already has a queued compaction");
		this.requestId = requestId;
	}
}

export class UnknownConversation extends Error {
	constructor() {
		super("Unknown conversation");
	}
}

/** The same fork request ID was reused for a different point or model. */
export class ForkRequestConflict extends Error {
	constructor() {
		super("Fork request ID already belongs to a different selection");
	}
}

/** The requested exact model is not present in the configured catalog. */
export class ForkModelUnavailable extends Error {
	constructor() {
		super("The selected fork model is not in Nest's configured catalog");
	}
}

/** The requested fork point is not a usable boundary on the source branch. */
export class ForkBoundaryError extends Error {
	readonly reason: "not-visible" | "incomplete-turn" | "missing-start" | "unrecorded-turn" | "incomplete-tip";

	constructor(reason: ForkBoundaryError["reason"]) {
		const messages = {
			"not-visible": "Fork point is not visible on the source branch",
			"incomplete-turn": "Fork point is not a completed turn",
			"missing-start": "Session start was not recorded",
			"unrecorded-turn": "Active turn has no recorded start",
			"incomplete-tip": "Tip is not a completed turn",
		};
		super(messages[reason]);
		this.reason = reason;
	}
}

/** Operate by conversation ID on a Harness with the branch runtime extension enabled. */
export class BranchRuntime {
	readonly #harness: Harness;
	readonly #resolveSkills?: ResolveSkills;
	readonly #models?: Models;
	readonly #compactions = new Map<string, Promise<CompactionOutcome>>();

	constructor(harness: Harness, resolveSkills?: ResolveSkills, models?: Models) {
		this.#harness = harness;
		this.#resolveSkills = resolveSkills;
		this.#models = models;
	}

	/** Accept a prompt durably, even if an earlier operation keeps it out of Durable's inbox for now. */
	async admitPrompt(target: ConversationId, input: BranchPrompt, context: Context) {
		const conversation = await this.#harness.conversation(target, context);
		if (!conversation) {
			throw new UnknownConversation();
		}
		return admitPrompt(conversation, input, context, this.#resolveSkills);
	}

	/** Wait for a native Durable submission handle; use admitPrompt when an immediate receipt is needed. */
	async submit(target: ConversationId, input: BranchPrompt, context: Context) {
		const receipt = await this.admitPrompt(target, input, context);
		const admission =
			receipt.kind === "held"
				? await waitForAdmission(this.#harness, receipt, context)
				: ({ status: "admitted", id: receipt.id } as const);
		if (admission?.status === "cancelled" && admission.reason === "checkout-claimed") {
			throw new CheckoutClaimConflict(admission.holder);
		}
		if (admission?.status !== "admitted") {
			throw new Error(
				`Prompt was not admitted: ${admission?.status === "cancelled" ? admission.reason : "session-ended"}`,
			);
		}
		const submission = await this.#harness.submission(admission.id, context);
		if (!submission) {
			throw new Error("Missing accepted Durable submission");
		}
		return submission;
	}

	/** Queue a model switch or compaction at an exact position among follow-ups. */
	queueCommand(target: ConversationId, command: OrderedCommand, context: Context) {
		return enqueueBranchCommand(this.#harness, target, command, context, this.#models);
	}

	/** Check whether the branch belongs to the project workspace that would govern a handoff. */
	async canHandoffClaude(target: ConversationId, context: Context) {
		return this.#harness.commit(
			async (tx) => !!(await tx.conversation(target)) && !!(await claudeCheckout(tx, target)),
			context,
		);
	}

	/** Review the text and checkout eligible for a Claude Code handoff. */
	previewClaude(target: ConversationId, model: string, context: Context) {
		return previewBranchClaude(this.#harness, target, model, context);
	}

	/** Stop this external handoff without affecting unrelated branch work. */
	stopClaude(target: ConversationId, id: string, context: Context) {
		return stopBranchClaude(this.#harness, target, id, context);
	}

	/** Clear lost-process uncertainty only after an operator checks the checkout. */
	acknowledgeClaude(target: ConversationId, id: string, context: Context) {
		return acknowledgeBranchClaude(this.#harness, target, id, context);
	}

	/** Recover the saved status of one ordered branch command. */
	commandStatus(target: ConversationId, kind: OrderedCommand["kind"], requestId: string, context: Context) {
		return branchCommandStatus(this.#harness, target, kind, requestId, context);
	}

	/** Queue a prepared summary on its immediate parent without waking a model. */
	deliverMergeBack(source: ConversationId, delivery: MergeBackDelivery, context: Context) {
		return deliverMergeBack(this.#harness, source, delivery, context);
	}

	/** Summarize the source at its next ordered boundary, then queue delivery on its parent. */
	requestMergeBack(source: ConversationId, requestId: string, context: Context) {
		return requestMergeBack(this.#harness, source, requestId, context);
	}

	/** Read the source request or parent delivery outcome without starting any work. */
	mergeBackStatus(source: ConversationId, requestId: string, context: Context) {
		return mergeBackStatus(this.#harness, source, requestId, context);
	}

	/** Cancel one merge-back before its append commits. */
	cancelMergeBack(source: ConversationId, requestId: string, context: Context) {
		return cancelMergeBack(this.#harness, source, requestId, context);
	}

	/** Read an immediate receipt for a prompt that waited behind a Nest operation. */
	heldPromptStatus(target: ConversationId, requestId: string, context: Context) {
		return heldPromptStatus(this.#harness, target, requestId, context);
	}

	/** Recover the original receipt and current state by branch and client request ID. */
	lookupPrompt(target: ConversationId, requestId: string, context: Context) {
		return this.#harness.commit(async (tx) => {
			if (!(await tx.conversation(target))) {
				return;
			}
			const held = await readHeldPrompt(tx, target, requestId);
			const heldReceipt = { kind: "held", target, requestId } as const;
			if (held && held.status !== "admitted") {
				return { kind: "held", receipt: heldReceipt, held } as const;
			}
			const submission = held
				? await tx.submission(held.id)
				: await tx.submissionByRequest(target, requestId);
			if (submission?.type !== "input") {
				return;
			}
			const receipt: PromptReceipt = held ? heldReceipt : { kind: "durable", id: submission.id };
			const live = submission.status === "placed" ? await tx.doc(LiveDoc, target) : undefined;
			const turn = live?.run?.inputs.includes(submission.id) ? live.run.first : undefined;
			return { kind: "submission", receipt, submission, turn } as const;
		}, context);
	}

	/** Withdraw one unplaced prompt; never stop a running turn or another submission. */
	async withdrawPrompt(target: ConversationId, requestId: string, context: Context) {
		// Nest-owned briefs and reports use this namespace and are not editable drafts.
		if (requestId.startsWith("nest.")) {
			return undefined;
		}
		let found = await this.lookupPrompt(target, requestId, context);
		if (found?.kind === "held" && found.held.status === "queued") {
			await this.cancelHeldPrompt(target, requestId, context);
			// Promotion can win before the held cancellation commits. Follow its durable submission.
			found = await this.lookupPrompt(target, requestId, context);
		}
		if (found?.kind !== "submission" || found.submission.status !== "queued") {
			return found;
		}
		const submission = await this.#harness.submission(found.submission.id, context);
		await submission?.abort(context);
		return this.lookupPrompt(target, requestId, context);
	}

	/** Read known successful turn boundaries for this history page, including inherited turns. */
	async completedTurns(entries: ReadonlyArray<EntryRecord>, context: Context) {
		const turns = await Promise.all(
			entries.flatMap((entry) => {
				if (entry.kind !== "pi.assistant" && entry.kind !== "pi.tool-result") {
					return [];
				}
				return [
					this.#harness
						.snapshot(CompletedTurn, entry.conversationId, String(entry.id), context)
						.then((boundary) =>
							boundary?.first === undefined
								? undefined
								: { conversationId: entry.conversationId, first: boundary.first, last: entry.id },
						),
				];
			}),
		);
		return turns.filter((turn) => turn !== undefined);
	}

	/** Cancel one held prompt before its admission to Durable. */
	cancelHeldPrompt(target: ConversationId, requestId: string, context: Context) {
		return cancelHeldPrompt(this.#harness, target, requestId, context);
	}

	/** Compact after all accepted branch work, or join the request already waiting for that branch. */
	async queueCompaction(target: ConversationId, context: Context) {
		const conversation = await this.#harness.conversation(target, context);
		if (!conversation) {
			throw new UnknownConversation();
		}
		const { token } = await this.#reserveCompaction(conversation, context);
		return { completion: this.#startCompactionWait(conversation, token) };
	}

	/** Accept or recover one manual compaction without waiting for its model call. */
	async requestCompaction(
		target: ConversationId,
		requestId: string,
		context: Context,
	): Promise<CompactionStatus> {
		const conversation = await this.#harness.conversation(target, context);
		if (!conversation) {
			throw new UnknownConversation();
		}
		const { token, queued } = await this.#reserveCompaction(conversation, context, requestId);
		if (queued) {
			void this.#startCompactionWait(conversation, token);
			return { status: "queued" };
		}
		const result = await this.compactionStatus(target, token, context);
		if (!result) {
			throw new Error("Missing accepted compaction receipt");
		}
		return result;
	}

	/** Read a receipt and, after handoff, the native task and summary write without starting a worker. */
	async compactionStatus(
		target: ConversationId,
		requestId: string,
		context: Context,
	): Promise<CompactionStatus | undefined> {
		const receipt = await this.#harness.snapshot(CompactionReceipt, target, requestId, context);
		const intent = receipt?.intent;
		if (!intent) {
			return undefined;
		}
		if (intent.status === "queued") {
			return { status: "queued" };
		}
		if (intent.status === "finished") {
			return intent.outcome;
		}
		const task = await this.#harness.getTask(intent.task, context);
		if (!task) {
			throw new Error("Missing transferred compaction task");
		}
		if (task.state.status !== "terminal") {
			return { status: "running" };
		}
		const { outcome } = task.state;
		const submission = await this.#compactionWrite(outcome, context);
		const write = await submission?.status(context);
		if (write?.status === "queued" || write?.status === "placed") {
			return { status: "running" };
		}
		return compactionOutcome(outcome, write);
	}

	/** Cancel only this queued request, or report that it crossed the handoff line. */
	async cancelCompaction(
		target: ConversationId,
		requestId: string,
		context: Context,
	): Promise<CompactionStatus | undefined> {
		if (await this.#cancelWaitingCompaction(target, context, requestId)) {
			return { status: "cancelled" };
		}
		return this.compactionStatus(target, requestId, context);
	}

	#reserveCompaction(conversation: Conversation, context: Context, requestId?: string) {
		return conversation.commit(async (tx) => {
			const branch = conversation.id;
			const { requests } = await tx.doc(PendingCompactions);
			const existing = requests.find((request) => request.branch === branch);
			const token = requestId ?? existing?.token ?? randomUUID();
			const receipt = await tx.doc(CompactionReceipt, branch, token, null);
			if (receipt.intent) {
				return { token, queued: receipt.intent.status === "queued" };
			}
			if (existing && existing.token !== token) {
				throw new CompactionPending(existing.token);
			}
			if (!existing) {
				requests.push({ branch, token });
			}
			receipt.intent = { status: "queued" };
			return { token, queued: true };
		}, context);
	}

	/** Resume pending requests when opening the writer; handed-off tasks are already owned by Durable. */
	async restoreCompactions(context: Context): Promise<void> {
		const pending = await this.#harness.snapshot(PendingCompactions, context);
		for (const { branch, token } of pending?.requests ?? []) {
			const conversation = await this.#harness.conversation(branch, context);
			if (conversation) {
				void this.#startCompactionWait(conversation, token);
			}
		}
	}

	#startCompactionWait(conversation: Conversation, token: string): Promise<CompactionOutcome> {
		const key = `${conversation.id}:${token}`;
		const existing = this.#compactions.get(key);
		if (existing) {
			return existing;
		}
		const completion = this.#compactWhenIdle(conversation, token)
			.catch((): CompactionOutcome => ({ status: "failed" }))
			.finally(() => this.#compactions.delete(key));
		this.#compactions.set(key, completion);
		return completion;
	}

	async #compactWhenIdle(conversation: Conversation, token: string): Promise<CompactionOutcome> {
		const context = BACKGROUND_CONTEXT;
		const target = conversation.id;
		let changed = Promise.withResolvers<void>();
		const observer = this.#harness.observeCommits({
			advance: () => changed.resolve(),
			end: () => changed.resolve(),
		});
		try {
			for (;;) {
				await conversation.waitForIdle(context);
				changed = Promise.withResolvers<void>();
				const ready = await conversation.commit(async (tx) => {
					const { requests } = await tx.doc(PendingCompactions);
					const index = requests.findIndex((request) => request.branch === target && request.token === token);
					if (index < 0) {
						return { status: "cancelled" } as const;
					}
					const { state, live } = await readBranch(tx, target);
					const receipt = await tx.doc(CompactionReceipt, target, token, null);
					if ((await tx.doc(Delegate, target)).cancellation) {
						requests.splice(index, 1);
						const outcome = { status: "cancelled" } as const;
						receipt.intent = { status: "finished", outcome };
						return outcome;
					}
					if (
						live.compactions?.length ||
						(await hasPendingAdmission(tx, target)) ||
						(await hasSettlementCutoff(tx, target))
					) {
						return { status: "waiting" } as const;
					}
					requests.splice(index, 1);
					if (!state.completed || live.runFailure) {
						const outcome = { status: "no-completed-turn" } as const;
						receipt.intent = { status: "finished", outcome };
						return outcome;
					}
					// A restart sees either the waiting request or the receipt pointing to the task, never both.
					const task = await tx.createTask(
						CompactionTask,
						{ reason: "manual" },
						{
							conversationId: target,
							ownership: { kind: "conversation" },
							background: false,
						},
					);
					receipt.intent = { status: "transferred", task };
					return { status: "started", task } as const;
				}, context);
				if (ready.status === "waiting") {
					await changed.promise;
					continue;
				}
				observer.detach();
				if (ready.status !== "started") {
					return ready;
				}
				const { outcome } = (await this.#harness.waitForTask(ready.task, context)).state;
				const submission = await this.#compactionWrite(outcome, context);
				return compactionOutcome(outcome, await submission?.wait(context));
			}
		} finally {
			observer.detach();
		}
	}

	#compactionWrite(outcome: TaskOutcome<CompactionResult>, context: Context) {
		return outcome.status === "completed" && outcome.result.submissionId !== undefined
			? this.#harness.submission(outcome.result.submissionId, context)
			: undefined;
	}

	/** Cancel only the waiting manual compaction. A task already handed to Durable is unaffected. */
	async cancelQueuedCompaction(
		target: ConversationId,
		context: Context,
	): Promise<"cancelled" | "not-queued"> {
		return (await this.#cancelWaitingCompaction(target, context)) ? "cancelled" : "not-queued";
	}

	#cancelWaitingCompaction(target: ConversationId, context: Context, requestId?: string): Promise<boolean> {
		return this.#harness.commit(async (tx) => {
			const { requests } = await tx.doc(PendingCompactions);
			const index = requests.findIndex(
				({ branch, token }) => branch === target && (requestId === undefined || token === requestId),
			);
			if (index < 0) {
				return false;
			}
			const receipt = await tx.doc(CompactionReceipt, target, requests[index].token, null);
			requests.splice(index, 1);
			receipt.intent = { status: "finished", outcome: { status: "cancelled" } };
			return true;
		}, context);
	}

	async stop(target: ConversationId, context: Context): Promise<void> {
		const conversation = await this.#harness.conversation(target, context);
		if (!conversation) {
			throw new UnknownConversation();
		}
		await conversation.commit(async (tx) => {
			await pauseBranchLoop(tx, target, "foreground-stop");
			await pauseBranchGoal(tx, target, "foreground-stop");
		}, context);
		await this.cancelQueuedCompaction(target, context);
		await withdrawHeld(conversation, context);
		await conversation.abort(context);
		await this.#harness.commit(async (tx) => {
			const { state, live } = await readBranch(tx, target);
			await reconcileForks(tx, state, live);
		}, context);
	}

	/** Fork through an exact successful turn visible on this branch, even while a later turn runs. */
	forkHistorical(
		source: ConversationId,
		request: ForkRequest & { at: EntryId },
		context: Context,
	): Promise<TipFork> {
		return this.#harness.commit(async (tx) => {
			const { state } = await readBranch(tx, source);
			const key = `fork:${request.id}`;
			const { at, model } = request;
			const existing = this.#recordForkSelection(state, key, { point: at, model });
			if (existing) {
				return existing;
			}
			const visible = await tx.scanEntries({ conversationId: source, minEntryId: at, maxEntryId: at }, 1);
			const entry = visible.items[0];
			if (entry?.id !== at) {
				throw new ForkBoundaryError("not-visible");
			}
			const { first } = await tx.doc(CompletedTurn, entry.conversationId, String(at), null);
			if (first === undefined) {
				throw new ForkBoundaryError("incomplete-turn");
			}
			return (state.forks[key] = await forkAt(tx, source, at, { first, last: at }, request.model));
		}, context);
	}

	/** Fork from the selected branch's session start, with no previous model-visible messages. */
	forkStart(source: ConversationId, request: ForkRequest, context: Context): Promise<TipFork> {
		return this.#harness.commit(async (tx) => {
			const { state } = await readBranch(tx, source);
			const key = `fork:${request.id}`;
			const existing = this.#recordForkSelection(state, key, { point: "start", model: request.model });
			if (existing) {
				return existing;
			}
			const start = await sessionStart(tx, source);
			if (start === undefined) {
				throw new ForkBoundaryError("missing-start");
			}
			return (state.forks[key] = await forkAt(tx, source, start, undefined, request.model));
		}, context);
	}

	/** Fork a completed tip, or bind the request to the turn still producing it. The ID is scoped to the source. */
	forkTip(source: ConversationId, request: ForkRequest, context: Context): Promise<TipFork> {
		return this.#harness.commit(async (tx) => {
			const { state, live } = await readBranch(tx, source);
			await reconcileForks(tx, state, live);
			const key = `fork:${request.id}`;
			const existing = this.#recordForkSelection(state, key, { point: "tip", model: request.model });
			if (existing) {
				return existing;
			}
			if (live.run) {
				const first = live.run.first;
				if (first === undefined) {
					throw new ForkBoundaryError("unrecorded-turn");
				}
				if ((await tx.task(live.run.taskId))?.abortRequested) {
					return (state.forks[key] = { status: "cancelled", reason: "turn-did-not-complete" });
				}
				if (state.completed?.first === first) {
					return (state.forks[key] = await forkAt(
						tx,
						source,
						state.completed.last,
						state.completed,
						request.model,
					));
				}
				if (state.pending) {
					state.pending.keys.push(key);
				} else {
					state.pending = { first, keys: [key] };
				}
				return (state.forks[key] = request.model
					? { status: "queued", model: request.model }
					: { status: "queued" });
			}
			if (live.runFailure || !state.completed) {
				throw new ForkBoundaryError("incomplete-tip");
			}
			const at = await tx.latestEntryId(source);
			if (at === undefined) {
				throw new ForkBoundaryError("incomplete-tip");
			}
			// An idle branch can set its model without appending a new entry, even at an inherited tip.
			const model = request.model ?? (await tx.doc(AgentDoc, source)).model;
			return (state.forks[key] = await forkAt(tx, source, at, state.completed, model));
		}, context);
	}

	#recordForkSelection(state: BranchBoundaryState, key: string, selection: ForkSelection) {
		const { point, model } = selection;
		const existing = state.forks[key];
		if (existing) {
			const saved = state.selections?.[key];
			if (
				saved
					? saved.point !== point ||
						saved.model?.provider !== model?.provider ||
						saved.model?.modelId !== model?.modelId
					: model !== undefined
			) {
				throw new ForkRequestConflict();
			}
			return copyFork(existing);
		}
		if (model && this.#models && !this.#models.getModel(model.provider, model.modelId)) {
			throw new ForkModelUnavailable();
		}
		state.selections ??= {};
		state.selections[key] = model ? { point, model } : { point };
	}

	/** Read a fork outcome, reconciling failed turns that never entered the successful-run hook. */
	forkStatus(source: ConversationId, id: string, context: Context): Promise<TipFork | undefined> {
		return this.#harness.commit(async (tx) => {
			const { state, live } = await readBranch(tx, source);
			await reconcileForks(tx, state, live);
			const operation = state.forks[`fork:${id}`];
			return operation && copyFork(operation);
		}, context);
	}

	/** Cancel just this request if it has not created a branch. */
	cancelFork(source: ConversationId, id: string, context: Context): Promise<TipFork | undefined> {
		return this.#harness.commit(async (tx) => {
			const { state, live } = await readBranch(tx, source);
			await reconcileForks(tx, state, live);
			const key = `fork:${id}`;
			const operation = state.forks[key];
			if (operation?.status !== "queued") {
				return operation && copyFork(operation);
			}
			if (state.pending) {
				state.pending.keys = state.pending.keys.filter((item) => item !== key);
				if (!state.pending.keys.length) {
					delete state.pending;
				}
			}
			return (state.forks[key] = { status: "cancelled", reason: "requested" });
		}, context);
	}
}

function copyFork(fork: TipFork): TipFork {
	return fork.status === "queued" && fork.model ? { ...fork, model: { ...fork.model } } : { ...fork };
}

async function readBranch(tx: Tx, id: ConversationId) {
	if (!(await tx.conversation(id))) {
		throw new UnknownConversation();
	}
	return { state: await tx.doc(BranchBoundaries, id), live: await tx.doc(LiveDoc, id) };
}

async function reconcileForks(tx: Tx, state: BranchBoundaryState, live: LiveState): Promise<void> {
	const pending = state.pending;
	if (!pending) {
		return;
	}
	if (live.run?.first === pending.first && !(await tx.task(live.run.taskId))?.abortRequested) {
		return;
	}
	for (const key of pending.keys) {
		state.forks[key] = { status: "cancelled", reason: "turn-did-not-complete" };
	}
	delete state.pending;
}

async function forkAt(
	tx: Tx,
	source: ConversationId,
	at: EntryId,
	completed: BranchBoundaryState["completed"],
	model: ModelRef | undefined,
): Promise<TipFork> {
	const branch = await tx.forkConversation(source, at, { ownership: { kind: "ownerless" } });
	await recordSessionFork(tx, { id: branch.id, parent: source, at });
	if (model) {
		await configure(tx, branch.id, { model });
	}
	const child = await tx.doc(BranchBoundaries, branch.id);
	if (completed) {
		child.completed = completed;
	}
	return { status: "forked", branch: branch.id, at };
}

const finishForks = defineTask<{ first: EntryId; last: EntryId }, { phase: "commit" }, null>({
	name: "nest.finish-tip-forks",
	version: 1,
	initial: () => ({ phase: "commit" }),
	phases: {
		commit: async ({ input }, runtime, context) => {
			await runtime.commit(async (tx) => {
				const state = await tx.doc(BranchBoundaries, runtime.conversationId);
				state.completed = input;
				state.completionAt = runtime.now();
				const boundary = await tx.doc(CompletedTurn, runtime.conversationId, String(input.last), null);
				boundary.first = input.first;
				const pending = state.pending;
				if (pending) {
					for (const key of pending.keys) {
						const fork = state.forks[key];
						if (pending.first !== input.first) {
							state.forks[key] = { status: "cancelled", reason: "turn-did-not-complete" };
						} else if (fork.status === "queued") {
							state.forks[key] = await forkAt(tx, runtime.conversationId, input.last, input, fork.model);
						}
					}
					delete state.pending;
				}
				return { status: "terminal", outcome: { status: "completed", result: null } };
			}, context);
		},
	},
	abort: async (_task, runtime, context) => {
		await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context);
	},
});

/** Hold Durable's final boundary until the intended tip and every fork at that tip are committed. */
export const branchRuntimeExtension = defineExtension({
	name: "nest.branch-runtime",
	tasks: [finishForks, drainAdmission, reportDelegateTurn],
	hooks: [
		hook(GenerationTask, {
			afterRun: ({ first, last }) => ({ tasks: [runEndTask(finishForks, { first, last })] }),
		}),
	],
});

/** A queued approval can launch only with the same operator-selected model after reopen. */
export function claudeHandoffPolicy(model: string) {
	return defineExtension({
		name: "nest.claude-handoff-policy",
		hooks: [hook(drainAdmission, { claudeAllowed: (selected) => selected === model })],
	});
}
