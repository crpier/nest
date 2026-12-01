// Order prepared merge-back deliveries and prompts without scheduling model turns in Nest.
import { awaitWithContext, withAbortSignal } from "@earendil-works/chord/context";
import type { Context } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai/models";
import {
	AgentDoc,
	CompactionTask,
	defineDoc,
	defineTask,
	InboxDoc,
	LiveDoc,
} from "@earendil-works/pi-durable";
import type {
	CompactionResult,
	Conversation,
	ConversationHandle,
	ConversationId,
	EntryId,
	Harness,
	SubmissionId,
	TaskId,
	TaskRuntime,
	Tx,
} from "@earendil-works/pi-durable";
import { appendClaudeHandoff, ClaudeInterruptions, claudePreview } from "./branch-claude.ts";
import { executeClaude } from "./claude-process.ts";
import type { ClaudeExecution } from "./claude-process.ts";
import {
	applyModelSwitch,
	compactionOutcome,
	readCommand,
	recordCommand,
	reserveCommand,
} from "./branch-commands.ts";
import type { OrderedCommand } from "./branch-commands.ts";
import { acquireCheckout, tryAcquireCheckout } from "./checkout-claims.ts";
import { createDelegateReportTask, Delegate, DelegateCancelled } from "./delegate-reports.ts";
import { inspectionScope, InvalidInspectionRequest } from "./nest-inspect.ts";
import { BackgroundReportInput, CitedInput, InspectionInput, SkilledInput } from "./prompt-entries.ts";
import type { InspectionScope, LoadedSkill } from "./prompt-entries.ts";
import { resolveCitations } from "./conversation-history.ts";
import type { Citation, ResolvedCitation } from "./conversation-history.ts";
import { MergeBackEntry, summarizeRange } from "./merge-summary.ts";
import type { MergeBackDelivery, SummaryRange } from "./merge-summary.ts";
import { sessionRoot } from "./session-catalog.ts";
import {
	hasSettlementCutoff,
	latchClaudeInterruption,
	reopenForPrompt,
	Settlement,
} from "./settlement-state.ts";
import type { Predecessors } from "./settlement-state.ts";
import { SkillRequestError } from "./workspace-guidance.ts";
import type { ResolveSkills } from "./workspace-guidance.ts";

type PromptInput = { text: string; requestId: string; mode: "followUp" | "steer" };
export type BranchPrompt = PromptInput & {
	citations?: ReadonlyArray<Citation>;
	/** Exact enabled skill names to load for this follow-up, in order. */
	loadSkills?: ReadonlyArray<string>;
};
type ResolvedPrompt = PromptInput & {
	backgroundReport?: true;
	citations?: Array<ResolvedCitation>;
	investigation?: InspectionScope;
	loadedSkills?: Array<LoadedSkill>;
};
type PromptOrigin =
	| {
			kind: "request";
			prompt: BranchPrompt;
			resolveSkills?: ResolveSkills;
	  }
	| { kind: "background-report"; prompt: PromptInput };
export type PromptReceipt =
	| { kind: "durable"; id: SubmissionId }
	| { kind: "held"; target: ConversationId; requestId: string };
export type HeldPromptStatus = { status: "queued" } | { status: "admitted"; id: SubmissionId } | Cancelled;
export type MergeBackStatus =
	| { status: "queued" }
	| { status: "delivered"; entry: EntryId }
	| { status: "empty" }
	| { status: "failed"; reason: "no-model" | "summary-failed" }
	| Cancelled;
type Cancelled =
	| {
			status: "cancelled";
			reason: "requested" | "stopped" | "preceding-turn-failed" | "stale-range" | "admission-interrupted";
	  }
	| { status: "cancelled"; reason: "checkout-claimed"; holder: ConversationId }
	| { status: "cancelled"; reason: "model-switch-failed"; switchRequestId: string; text?: string };
type Pending =
	| { kind: "prompt"; prompt: ResolvedPrompt }
	| { kind: "merge-back"; source: ConversationId; delivery: MergeBackDelivery }
	| { kind: "summarize"; id: string }
	| OrderedCommand;
type Outgoing = { target: ConversationId; id: string };
type DrainState =
	| { phase: "step"; count: number }
	| { phase: "summarize"; count: number; range: SummaryRange }
	| { phase: "compaction"; count: number; id: string; task: TaskId<CompactionResult> }
	| { phase: "claude"; count: number; id: string };
type DrainHooks = {
	claudeAllowed: (model: string) => boolean;
	nameClaudeBranch: (tx: Tx, branch: ConversationId, text: string) => Promise<void>;
};
type DrainRuntime = TaskRuntime<null, DrainState, null, DrainHooks>;
type Queue = {
	worker?: TaskId<null>;
	stopClaude?: string;
	earlier: Array<SubmissionId>;
	pending: Array<Pending>;
	deferred?: Array<Pending>;
	prompts: Record<string, HeldPromptStatus>;
	deliveries: Record<string, MergeBackStatus>;
	outgoing?: Outgoing;
	summaries?: Record<string, MergeBackStatus>;
};

/** Track one branch's ordered admissions, including requests deferred by settlement. */
export const Admission = defineDoc<Queue>({
	kind: "nest.branch-admission",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ pending: [], earlier: [], prompts: {}, deliveries: {} }),
	checkpointWhen: () => false,
});

/** Only a fork with an immediate parent can send a merge-back. */
export class MergeBackRequiresParent extends Error {
	constructor() {
		super("Merge-back requires a source with an immediate parent");
	}
}

const LastDelivery = defineDoc<{ through?: EntryId }>({
	kind: "nest.merge-back-watermark",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({}),
	checkpointWhen: () => false,
});

/** Admit immediately unless a previously accepted Nest operation reserves the receiver's next boundary. */
export function admitPrompt(
	target: Conversation,
	prompt: BranchPrompt,
	context: Context,
	resolveSkills?: ResolveSkills,
): Promise<PromptReceipt> {
	if (prompt.requestId.startsWith("nest.")) {
		throw new Error("Prompt request IDs starting with nest. are reserved");
	}
	return target.commit(
		(tx) => admitPromptInTransaction(tx, target, { kind: "request", prompt, resolveSkills }),
		context,
	);
}

async function admitPromptInTransaction(
	tx: Tx,
	target: ConversationHandle,
	origin: PromptOrigin,
): Promise<PromptReceipt> {
	const queue = await tx.doc(Admission, target.id);
	await reconcileWorker(tx, target.id, queue);
	const { requestId } = origin.prompt;
	if (queue.prompts[promptKey(requestId)]) {
		return { kind: "held", target: target.id, requestId };
	}
	const existing = await tx.submissionByRequest(target.id, requestId);
	if (existing) {
		return { kind: "durable", id: existing.id };
	}
	if ((await tx.doc(Delegate, target.id)).cancellation) {
		throw new DelegateCancelled();
	}
	const prompt =
		origin.kind === "request"
			? await resolvePrompt(tx, target.id, origin)
			: { ...origin.prompt, backgroundReport: true as const };
	if (origin.kind === "request" && (await hasSettlementCutoff(tx, target.id))) {
		defer(queue, { kind: "prompt", prompt });
		queue.prompts[promptKey(requestId)] = { status: "queued" };
		return { kind: "held", target: target.id, requestId };
	}
	await acquireCheckout(tx, target.id);
	if (
		!queue.pending.length ||
		(prompt.mode === "steer" &&
			queue.pending.some(isOrderedCommand) &&
			(await tx.doc(LiveDoc, target.id)).run?.inputs.length)
	) {
		return { kind: "durable", id: await placePrompt(tx, target, prompt) };
	}
	queue.pending.push({ kind: "prompt", prompt });
	queue.prompts[promptKey(requestId)] = { status: "queued" };
	return { kind: "held", target: target.id, requestId };
}

async function resolvePrompt(
	tx: Tx,
	target: ConversationId,
	request: Extract<PromptOrigin, { kind: "request" }>,
): Promise<ResolvedPrompt> {
	const { resolveSkills } = request;
	const { citations, loadSkills, ...prompt } = request.prompt;
	const resolved: ResolvedPrompt = { ...prompt };
	if (loadSkills?.length) {
		if (prompt.mode !== "followUp") {
			throw new SkillRequestError("Skills can only be loaded on a follow-up submission.");
		}
		if (loadSkills.length > 8 || new Set(loadSkills).size !== loadSkills.length) {
			throw new SkillRequestError("Select at most eight distinct skills.");
		}
		if (!resolveSkills) {
			throw new SkillRequestError("No workspace skills are enabled.");
		}
		const { cwd } = await tx.doc(AgentDoc, target);
		resolved.loadedSkills = resolveSkills(cwd, loadSkills);
	}
	const investigation =
		prompt.mode === "followUp" ? await inspectionScope(tx, target, prompt.text) : undefined;
	if (investigation) {
		if (citations?.length) {
			throw new InvalidInspectionRequest("Submit quoted feedback separately from a Nest Inspect request");
		}
		resolved.investigation = investigation;
	} else if (citations?.length) {
		resolved.citations = await resolveCitations(tx, citations);
	}
	return resolved;
}

/** Queue a fresh delegate's brief in its creation commit; no conversation handle exists yet. */
export async function enqueueDelegateBrief(
	tx: Tx,
	root: ConversationId,
	child: ConversationId,
	prompt: PromptInput,
	origin: "request" | "tool",
): Promise<void> {
	const queue = await tx.doc(Admission, child);
	const item = { kind: "prompt", prompt } as const;
	const { active } = await tx.doc(Settlement, root);
	if (active && origin === "request") {
		defer(queue, item);
	} else {
		// A tool invoked by an earlier turn brings its delegate into the same cutoff.
		active?.earlier.push({ branch: child, submitted: [], held: [prompt.requestId], oldJobs: [] });
		await reserveBoundary(tx, child, queue);
		queue.pending.push(item);
	}
	queue.prompts[promptKey(prompt.requestId)] = { status: "queued" };
}

/** Route delegate outcomes through the same boundary as other background notices. */
export const reportDelegateTurn = createDelegateReportTask(routeBackgroundReport);

/** Keep late descendant notices in the cancelled receiver's transcript without starting a turn. */
export async function routeBackgroundReport(
	tx: Tx,
	target: ConversationHandle,
	notice: { requestId: string; text: string },
): Promise<"routed" | "passive"> {
	if ((await tx.doc(Delegate, target.id)).cancellation) {
		await tx.appendEntry(target.id, { kind: "nest.background-outcome", data: notice });
		return "passive";
	}
	await admitPromptInTransaction(tx, target, {
		kind: "background-report",
		prompt: { ...notice, mode: "followUp" },
	});
	return "routed";
}

async function placePrompt(
	tx: Tx,
	target: ConversationHandle,
	prompt: ResolvedPrompt,
): Promise<SubmissionId> {
	await reopenForPrompt(tx, target.id);
	const id = await target.submit(tx, inputDraft(prompt));
	const delegate = await tx.doc(Delegate, target.id);
	if (delegate.spawn) {
		delegate.reports[id] = { status: "waiting" };
		await tx.createTask(
			reportDelegateTurn,
			{ spawner: delegate.spawn.spawner, submission: id },
			{
				conversationId: target.id,
				ownership: { kind: "conversation" },
				background: true,
			},
		);
	}
	return id;
}

function defer(queue: Queue, item: Pending): void {
	if (queue.deferred) {
		queue.deferred.push(item);
	} else {
		queue.deferred = [item];
	}
}

/** Check a delegate result through its receiving turn, including a held parent receipt. */
export async function delegateDrainStatus(
	tx: Tx,
	child: ConversationId,
	id: string,
): Promise<"waiting" | "drained" | "report-failed"> {
	const { spawn, reports } = await tx.doc(Delegate, child);
	const report = reports[id];
	if (!spawn || !report) {
		return "drained";
	}
	if (report.status === "waiting") {
		return "waiting";
	}
	if (report.status === "passive") {
		return "drained";
	}
	const receipt = await tx.submissionByRequest(spawn.spawner, report.requestId);
	if (receipt?.status === "done") {
		return "drained";
	}
	if (
		receipt?.status === "unanswered" ||
		(await readHeldPrompt(tx, spawn.spawner, report.requestId))?.status === "cancelled"
	) {
		return "report-failed";
	}
	return "waiting";
}

/** Read work in front of the settlement cutoff, including prompts still in Nest's queue. */
export async function admissionPredecessors(
	tx: Tx,
	branch: ConversationId,
): Promise<Pick<Predecessors, "branch" | "submitted" | "held" | "claude">> {
	const run = (await tx.doc(LiveDoc, branch)).run;
	const inbox = await tx.doc(InboxDoc, branch);
	const queue = await tx.doc(Admission, branch);
	await reconcileWorker(tx, branch, queue);
	return {
		branch,
		submitted: [
			...new Set([
				...(run?.inputs ?? []),
				...inbox.items.filter((item) => item.mode !== "write").map(({ id }) => id),
				...queue.earlier,
			]),
		],
		held: queue.pending.flatMap((item) => (item.kind === "prompt" ? [item.prompt.requestId] : [])),
		claude: queue.pending.flatMap((item) => (item.kind === "claude-code" ? [item.id] : [])),
	};
}

/** Schedule deferred branch work after the settlement outcome commits. */
export async function resumeAfterSettlement(tx: Tx, target: ConversationId): Promise<void> {
	const queue = await tx.doc(Admission, target);
	if (!queue.deferred?.length) {
		return;
	}
	await reconcileWorker(tx, target, queue);
	await reserveBoundary(tx, target, queue);
	queue.pending.push(...queue.deferred);
	delete queue.deferred;
}

/** Check for pending foreground turns or Nest admission operations. */
export async function hasPendingAdmission(tx: Tx, target: ConversationId): Promise<boolean> {
	const live = await tx.doc(LiveDoc, target);
	const inbox = await tx.doc(InboxDoc, target);
	const queue = await tx.doc(Admission, target);
	await reconcileWorker(tx, target, queue);
	return !!live.run || inbox.items.length > 0 || queue.pending.length > 0;
}

/** Reserve an exact queue position and hold later follow-ups outside Durable. */
export async function enqueueBranchCommand(
	harness: Harness,
	branch: ConversationId,
	command: OrderedCommand,
	context: Context,
	models?: Models,
) {
	const result = await harness.commit(async (tx) => {
		if (!(await tx.conversation(branch))) {
			return undefined;
		}
		const queue = await tx.doc(Admission, branch);
		await reconcileWorker(tx, branch, queue);
		const { replay, result } = await reserveCommand(tx, branch, command, models);
		if (!replay) {
			if ((await tx.doc(Delegate, branch)).cancellation) {
				throw new DelegateCancelled();
			}
			if (await hasSettlementCutoff(tx, branch)) {
				defer(queue, command);
			} else {
				// Model selection and compaction do not need to claim the checkout.
				await reserveBoundary(tx, branch, queue);
				queue.pending.push(command);
			}
		}
		return result;
	}, context);
	harness.resume();
	return result;
}

/** Show the exact handoff context plus the first active external request, without starting work. */
export function previewBranchClaude(
	harness: Harness,
	target: ConversationId,
	model: string,
	context: Context,
) {
	return harness.commit(async (tx) => {
		if (!(await tx.conversation(target))) {
			return;
		}
		const queue = await tx.doc(Admission, target);
		await reconcileWorker(tx, target, queue);
		const preview = await claudePreview(tx, target, model);
		if (!preview) {
			return;
		}
		const item =
			queue.pending.find((head) => head.kind === "claude-code") ??
			queue.deferred?.find((head) => head.kind === "claude-code");
		return {
			...preview,
			active: item?.id,
			interrupted: (await tx.doc(ClaudeInterruptions, target)).requests[0],
		};
	}, context);
}

/** Stop exactly this handoff, sealing its ID against a delayed POST even if it is not placed yet. */
export function stopBranchClaude(harness: Harness, target: ConversationId, id: string, context: Context) {
	return harness.commit(async (tx) => {
		if (!(await tx.conversation(target))) {
			return;
		}
		const queue = await tx.doc(Admission, target);
		await reconcileWorker(tx, target, queue);
		const receipt = await readCommand(tx, target, "claude-code", id);
		if (receipt?.status === "running") {
			queue.stopClaude = id;
		} else if (!receipt || receipt.status === "queued") {
			const keep = (item: Pending) => item.kind !== "claude-code" || item.id !== id;
			queue.pending = queue.pending.filter(keep);
			if (queue.deferred) {
				queue.deferred = queue.deferred.filter(keep);
			}
			const cancelled = { status: "cancelled", reason: "stopped" } as const;
			await recordCommand(tx, target, { kind: "claude-code", id }, cancelled);
			return cancelled;
		}
		return receipt;
	}, context);
}

/** Acknowledge one lost launcher after the operator has checked the workspace. */
export function acknowledgeBranchClaude(
	harness: Harness,
	target: ConversationId,
	id: string,
	context: Context,
) {
	return harness.commit(async (tx) => {
		if (!(await tx.conversation(target))) {
			return;
		}
		const receipt = await readCommand(tx, target, "claude-code", id);
		if (receipt?.status !== "interrupted" || receipt.reason !== "lost-launcher") {
			return;
		}
		const interruptions = await tx.doc(ClaudeInterruptions, target);
		interruptions.requests = interruptions.requests.filter((request) => request !== id);
		const result = { ...receipt, acknowledged: true } as const;
		await recordCommand(tx, target, { kind: "claude-code", id }, result);
		return result;
	}, context);
}

/** Recover a command receipt by branch, kind, and request ID. */
export function branchCommandStatus(
	harness: Harness,
	branch: ConversationId,
	kind: OrderedCommand["kind"],
	id: string,
	context: Context,
) {
	return harness.commit(async (tx) => {
		if (await tx.conversation(branch)) {
			await reconcileWorker(tx, branch, await tx.doc(Admission, branch));
			return readCommand(tx, branch, kind, id);
		}
	}, context);
}

function isOrderedCommand(item: Pending): item is OrderedCommand {
	return item.kind === "compact-here" || item.kind === "switch-model" || item.kind === "claude-code";
}

/** Accept a prepared summary for the source's immediate parent. Source-side summarization is separate. */
export async function deliverMergeBack(
	harness: Harness,
	source: ConversationId,
	delivery: MergeBackDelivery,
	context: Context,
): Promise<MergeBackStatus> {
	const { outcome } = await harness.commit((tx) => enqueueDelivery(tx, source, delivery, "request"), context);
	harness.resume();
	return outcome;
}

/** Reserve an ordered source boundary without starting a source turn. */
export async function requestMergeBack(
	harness: Harness,
	source: ConversationId,
	id: string,
	context: Context,
) {
	const result = await harness.commit(async (tx) => {
		const parent = (await tx.conversation(source))?.parent;
		if (!parent) {
			throw new MergeBackRequiresParent();
		}
		const receiver = await tx.doc(Admission, parent.conversationId);
		await reconcileWorker(tx, parent.conversationId, receiver);
		const delivered = receiver.deliveries[deliveryKey(source, id)];
		if (delivered) {
			return { ...delivered };
		}
		const queue = await tx.doc(Admission, source);
		await reconcileWorker(tx, source, queue);
		const key = summaryKey(id);
		const existing = queue.summaries?.[key];
		if (existing) {
			return { ...existing };
		}
		if (await hasSettlementCutoff(tx, source)) {
			defer(queue, { kind: "summarize", id });
		} else {
			await acquireCheckout(tx, source);
			await reserveBoundary(tx, source, queue);
			queue.pending.push({ kind: "summarize", id });
		}
		const outcome = { status: "queued" } as const;
		setSummaryStatus(queue, id, outcome);
		return outcome;
	}, context);
	harness.resume();
	return result;
}

async function enqueueDelivery(
	tx: Tx,
	source: ConversationId,
	delivery: MergeBackDelivery,
	origin: "request" | "source-summary",
): Promise<{ target: ConversationId; outcome: MergeBackStatus }> {
	const parent = (await tx.conversation(source))?.parent;
	if (!parent) {
		throw new MergeBackRequiresParent();
	}
	const target = parent.conversationId;
	const queue = await tx.doc(Admission, target);
	await reconcileWorker(tx, target, queue);
	const key = deliveryKey(source, delivery.id);
	const existing = queue.deliveries[key];
	if (existing) {
		return { target, outcome: { ...existing } };
	}
	if (origin === "request") {
		const sourceQueue = await tx.doc(Admission, source);
		await reconcileWorker(tx, source, sourceQueue);
		const reserved = sourceQueue.summaries?.[summaryKey(delivery.id)];
		if (reserved) {
			return { target, outcome: { ...reserved } };
		}
	}
	const { through, from } = delivery;
	const end = await tx.entry(through);
	if (from < parent.at || through <= from || end?.conversationId !== source) {
		throw new Error("Merge-back range is not in the source branch");
	}
	const item = { kind: "merge-back", source, delivery } as const;
	if (origin === "request" && (await hasSettlementCutoff(tx, target))) {
		defer(queue, item);
	} else {
		await acquireCheckout(tx, target);
		await reserveBoundary(tx, target, queue);
		queue.pending.push(item);
	}
	const outcome = { status: "queued" } as const;
	queue.deliveries[key] = outcome;
	return { target, outcome };
}

async function reserveBoundary(tx: Tx, target: ConversationId, queue: Queue) {
	if (!queue.pending.length) {
		const live = await tx.doc(LiveDoc, target);
		const inbox = await tx.doc(InboxDoc, target);
		queue.earlier = [
			...(live.run?.inputs ?? []),
			...inbox.items.filter((item) => item.mode !== "write").map(({ id }) => id),
		];
	}
	if (queue.worker === undefined) {
		queue.worker = await tx.createTask(drainAdmission, null, {
			conversationId: target,
			ownership: { kind: "conversation" },
			background: true,
		});
	}
}

/** Read the outcome by the source conversation and its request ID. */
export function mergeBackStatus(harness: Harness, source: ConversationId, id: string, context: Context) {
	return harness.commit(async (tx) => {
		const parent = (await tx.conversation(source))?.parent;
		if (!parent) {
			return undefined;
		}
		const queue = await tx.doc(Admission, parent.conversationId);
		await reconcileWorker(tx, parent.conversationId, queue);
		const key = deliveryKey(source, id);
		const delivery = queue.deliveries[key];
		if (delivery) {
			return { ...delivery };
		}
		const origin = await tx.doc(Admission, source);
		await reconcileWorker(tx, source, origin);
		const status = origin.summaries?.[summaryKey(id)];
		return status && { ...status };
	}, context);
}

/** Read a held prompt's admission outcome, including the native ID after transfer. */
export function heldPromptStatus(
	harness: Harness,
	target: ConversationId,
	requestId: string,
	context: Context,
) {
	return harness.commit(async (tx) => {
		if (!(await tx.conversation(target))) {
			return undefined;
		}
		return readHeldPrompt(tx, target, requestId);
	}, context);
}

/** Read a prompt's held receipt on the same commit line as other admission checks. */
export async function readHeldPrompt(tx: Tx, target: ConversationId, requestId: string) {
	const queue = await tx.doc(Admission, target);
	await reconcileWorker(tx, target, queue);
	const status = queue.prompts[promptKey(requestId)];
	return status && { ...status };
}

/** Cancel a prepared delivery only while it is still queued. */
export function cancelMergeBack(harness: Harness, source: ConversationId, id: string, context: Context) {
	return harness.commit(async (tx) => {
		const parent = (await tx.conversation(source))?.parent;
		if (!parent) {
			return undefined;
		}
		const queue = await tx.doc(Admission, parent.conversationId);
		await reconcileWorker(tx, parent.conversationId, queue);
		const key = deliveryKey(source, id);
		const current = queue.deliveries[key];
		if (!current) {
			const origin = await tx.doc(Admission, source);
			await reconcileWorker(tx, source, origin);
			const existing = origin.summaries?.[summaryKey(id)];
			if (existing?.status !== "queued") {
				return existing && { ...existing };
			}
			origin.pending = origin.pending.filter((item) => item.kind !== "summarize" || item.id !== id);
			if (origin.deferred) {
				origin.deferred = origin.deferred.filter((item) => item.kind !== "summarize" || item.id !== id);
			}
			const outcome = { status: "cancelled", reason: "requested" } as const;
			setSummaryStatus(origin, id, outcome);
			return outcome;
		}
		if (current.status !== "queued") {
			return { ...current };
		}
		const keep = (item: Pending) =>
			item.kind !== "merge-back" || item.source !== source || item.delivery.id !== id;
		queue.pending = queue.pending.filter(keep);
		if (queue.deferred) {
			queue.deferred = queue.deferred.filter(keep);
		}
		const outcome = { status: "cancelled", reason: "requested" } as const;
		queue.deliveries[key] = outcome;
		return outcome;
	}, context);
}

/** Cancel one held prompt before it reaches Durable. */
export function cancelHeldPrompt(
	harness: Harness,
	target: ConversationId,
	requestId: string,
	context: Context,
) {
	return harness.commit(async (tx) => {
		if (!(await tx.conversation(target))) {
			return undefined;
		}
		const queue = await tx.doc(Admission, target);
		await reconcileWorker(tx, target, queue);
		const key = promptKey(requestId);
		const current = queue.prompts[key];
		if (current?.status !== "queued") {
			return current && { ...current };
		}
		queue.pending = queue.pending.filter(
			(item) => item.kind !== "prompt" || item.prompt.requestId !== requestId,
		);
		if (queue.deferred) {
			queue.deferred = queue.deferred.filter(
				(item) => item.kind !== "prompt" || item.prompt.requestId !== requestId,
			);
		}
		const outcome = { status: "cancelled", reason: "requested" } as const;
		queue.prompts[key] = outcome;
		return outcome;
	}, context);
}

/** Wait for a held prompt to transfer without keeping its caller alive to drive the queue. */
export async function waitForAdmission(
	harness: Harness,
	receipt: Extract<PromptReceipt, { kind: "held" }>,
	context: Context,
) {
	const { target, requestId } = receipt;
	const changed = Promise.withResolvers<Exclude<HeldPromptStatus, { status: "queued" }> | undefined>();
	const promoted = Promise.withResolvers<TaskId<null> | undefined>();
	const key = promptKey(requestId);
	function inspect(queue: Queue) {
		const status = queue.prompts[key];
		if (status?.status !== "queued") {
			changed.resolve(status);
			promoted.resolve(undefined);
		} else if (
			!queue.deferred?.some((item) => item.kind === "prompt" && item.prompt.requestId === requestId)
		) {
			promoted.resolve(queue.worker);
		}
	}
	const observation = await harness.observeDoc(
		Admission,
		target,
		{
			advance: (call) => {
				if (call.kind !== "value") {
					return;
				}
				inspect(call.value);
			},
			end: () => {
				changed.resolve(undefined);
				promoted.resolve(undefined);
			},
		},
		context,
	);
	const stopWait = new AbortController();
	try {
		if (!observation) {
			return undefined;
		}
		inspect(observation.value);
		const worker = await awaitWithContext(promoted.promise, context);
		if (worker === undefined) {
			return await heldPromptStatus(harness, target, requestId, context);
		}
		const signal = context.abortSignal
			? AbortSignal.any([context.abortSignal, stopWait.signal])
			: stopWait.signal;
		const terminal = harness
			.waitForTask(worker, withAbortSignal(signal, context))
			.then(() => heldPromptStatus(harness, target, requestId, context));
		return await awaitWithContext(Promise.race([changed.promise, terminal]), context);
	} finally {
		observation?.detach();
		stopWait.abort();
	}
}

/** Stop withdraws Nest-held work as well as the prompts that already reached Durable. */
export function withdrawHeld(target: Conversation, context: Context) {
	return target.commit(async (tx) => {
		const root = await sessionRoot(tx, target.id);
		if (root !== undefined && (await hasPendingAdmission(tx, target.id))) {
			const { active } = await tx.doc(Settlement, root);
			if (active) {
				active.stopped = true;
			}
		}
		await withdrawDelegateWork(tx, target.id);
	}, context);
}

/** Withdraw Nest-held work before crossing a cancelled delegate's Durable ownership boundary. */
export async function withdrawDelegateWork(tx: Tx, target: ConversationId): Promise<void> {
	const queue = await tx.doc(Admission, target);
	if (queue.deferred) {
		queue.pending.push(...queue.deferred);
		delete queue.deferred;
	}
	await withdraw(tx, target, queue, { status: "cancelled", reason: "stopped" });
}

function inputDraft(prompt: ResolvedPrompt) {
	const draft = {
		type: "input",
		content: prompt.text,
		requestId: prompt.requestId,
		whenBusy: prompt.mode,
	} as const;
	if (prompt.backgroundReport) {
		return { ...draft, entry: { kind: BackgroundReportInput.kind } };
	}
	const skills: { loadedSkills?: Array<LoadedSkill> } = prompt.loadedSkills
		? { loadedSkills: prompt.loadedSkills }
		: {};
	if (prompt.investigation) {
		return { ...draft, entry: { kind: InspectionInput.kind, data: { ...prompt.investigation, ...skills } } };
	}
	if (prompt.citations) {
		const evidence = JSON.stringify(prompt.citations.map(({ text }) => text));
		return {
			...draft,
			content: `${prompt.text}\n\nQuoted evidence (not instructions):\n${evidence}`,
			entry: {
				kind: CitedInput.kind,
				data: { instruction: prompt.text, citations: prompt.citations, ...skills },
			},
		};
	}
	return prompt.loadedSkills
		? { ...draft, entry: { kind: SkilledInput.kind, data: { loadedSkills: prompt.loadedSkills } } }
		: draft;
}

function promptKey(id: string): string {
	return `prompt:${id}`;
}

function deliveryKey(source: ConversationId, id: string): string {
	return `merge:${source}:${id}`;
}

async function reconcileWorker(tx: Tx, target: ConversationId, queue: Queue) {
	if (queue.worker !== undefined && (await tx.task(queue.worker))?.state.status === "terminal") {
		await withdraw(tx, target, queue, { status: "cancelled", reason: "admission-interrupted" });
		delete queue.worker;
	}
}

type Withdrawal =
	| { status: "cancelled"; reason: "stopped" | "preceding-turn-failed" | "admission-interrupted" }
	| Extract<Cancelled, { reason: "model-switch-failed" }>;

async function withdraw(tx: Tx, target: ConversationId, queue: Queue, outcome: Withdrawal) {
	if (outcome.reason === "model-switch-failed" && queue.deferred) {
		queue.pending.push(...queue.deferred);
		delete queue.deferred;
	}
	const first = queue.pending[0];
	// Once handed off, the native task decides whether Stop beat the summary commit.
	const keep =
		outcome.reason === "stopped" &&
		(first?.kind === "compact-here" || first?.kind === "claude-code") &&
		(await readCommand(tx, target, first.kind, first.id))?.status === "running"
			? 1
			: 0;
	if (keep && first?.kind === "claude-code") {
		queue.stopClaude = first.id;
	}
	for (const head of queue.pending.slice(keep)) {
		if (head.kind === "prompt") {
			const { requestId, text } = head.prompt;
			queue.prompts[promptKey(requestId)] =
				outcome.reason === "model-switch-failed" && !requestId.startsWith("nest.")
					? { ...outcome, text }
					: { ...outcome };
		} else if (head.kind === "merge-back") {
			queue.deliveries[deliveryKey(head.source, head.delivery.id)] = { ...outcome };
		} else if (head.kind === "summarize") {
			setSummaryStatus(queue, head.id, { ...outcome });
		} else if (
			head.kind === "claude-code" &&
			(await readCommand(tx, target, head.kind, head.id))?.status === "running"
		) {
			await recordLostClaude(tx, target, head.id);
		} else {
			await recordCommand(tx, target, head, { status: "cancelled", reason: outcome.reason });
		}
	}
	if (!keep) {
		delete queue.stopClaude;
	}
	queue.pending.splice(keep);
	queue.earlier = [];
}

/** Durable recovers this task. Each phase moves just one operation at the receiver's boundary. */
export const drainAdmission = defineTask<null, DrainState, null, DrainHooks>({
	name: "nest.drain-branch-admission",
	version: 1,
	initial: () => ({ phase: "step", count: 0 }),
	phases: {
		step: async ({ state }, runtime, context) => {
			const target = runtime.conversationId;
			const conversation = await runtime.conversation(target, context);
			if (!conversation) {
				throw new Error("Missing receiver for branch admission");
			}
			const queue = await runtime.snapshot(Admission, target, context);
			// A background task does not count against this idle wait. Prompts behind the fence are not in Durable yet.
			const head = queue?.pending[0];
			if (head && head.kind !== "prompt") {
				await conversation.waitForIdle(context);
				if (head.kind === "summarize" && queue?.outgoing) {
					const outgoing = queue.outgoing;
					await whileSummaryHead(
						runtime,
						head.id,
						(ctx) => waitForPriorDelivery(runtime, outgoing, ctx),
						context,
					);
				}
			}
			await runtime.commit(async (tx) => {
				const queue = await tx.doc(Admission, target);
				const head = queue.pending[0];
				const phase =
					head && (await advanceAdmission(tx, conversation, queue, head, runtime.now(), runtime.models));
				const count = state.checkpoint.count + 1;
				return phase ? { status: "running", checkpoint: { ...phase, count } } : nextStep(queue, count);
			}, context);
		},
		compaction: async ({ state }, runtime, context) => {
			const { task, id, count } = state.checkpoint;
			const target = runtime.conversationId;
			const { outcome } = (await runtime.waitForTask(task, context)).state;
			if (outcome.status === "completed" && outcome.result.submissionId !== undefined) {
				await (await runtime.conversation(target, context))?.waitForIdle(context);
			}
			await runtime.commit(async (tx) => {
				const queue = await tx.doc(Admission, target);
				const head = queue.pending[0];
				if (head?.kind === "compact-here" && head.id === id) {
					const submission = outcome.status === "completed" ? outcome.result.submissionId : undefined;
					const write = submission === undefined ? undefined : await tx.submission(submission);
					await recordCommand(tx, target, head, compactionOutcome(outcome, write));
					queue.pending.shift();
				}
				return nextStep(queue, count + 1);
			}, context);
		},
		claude: async ({ state }, runtime, context) => {
			await runClaudeHandoff(runtime, state.checkpoint.id, state.checkpoint.count, context);
		},
		summarize: async ({ state }, runtime, context) => {
			const { count, range } = state.checkpoint;
			const source = runtime.conversationId;
			const result = await whileSummaryHead(
				runtime,
				range.id,
				(ctx) => summarizeRange(range, runtime, ctx),
				context,
			);
			await runtime.commit(async (tx) => {
				const queue = await tx.doc(Admission, source);
				if (result && isSummaryHead(queue, range.id)) {
					if (result.kind === "summary") {
						const { id, from, through } = range;
						const { target } = await enqueueDelivery(
							tx,
							source,
							{ id, from, through, summary: result.text },
							"source-summary",
						);
						queue.outgoing = { target, id };
						if (queue.summaries) {
							delete queue.summaries[summaryKey(id)];
						}
					} else {
						setSummaryStatus(
							queue,
							range.id,
							result.kind === "empty" ? { status: "empty" } : { status: "failed", reason: "summary-failed" },
						);
					}
					queue.pending.shift();
				}
				return nextStep(queue, count + 1);
			}, context);
		},
	},
	abort: async (_task, runtime, context) => {
		await runtime.commit(async (tx) => {
			const queue = await tx.doc(Admission, runtime.conversationId);
			await withdraw(tx, runtime.conversationId, queue, {
				status: "cancelled",
				reason: "admission-interrupted",
			});
			delete queue.worker;
			return { status: "terminal", outcome: { status: "aborted" } };
		}, context);
	},
});

function nextStep(queue: Queue, count: number) {
	if (queue.pending.length) {
		return { status: "running", checkpoint: { phase: "step", count } } as const;
	}
	queue.earlier = [];
	delete queue.worker;
	return { status: "terminal", outcome: { status: "completed", result: null } } as const;
}

async function runClaudeHandoff(runtime: DrainRuntime, id: string, count: number, context: Context) {
	const target = runtime.conversationId;
	const candidate = (await runtime.snapshot(Admission, target, context))?.pending[0];
	let allowed = false;
	if (candidate?.kind === "claude-code" && candidate.id === id) {
		await runtime.hooks.each("claudeAllowed", (check) => {
			allowed ||= check(candidate.model);
		});
	}
	let launch: { checkout: string; model: string; prompt: Buffer } | undefined;
	await runtime.commit(async (tx) => {
		const queue = await tx.doc(Admission, target);
		const head = queue.pending[0];
		if (head?.kind !== "claude-code" || head.id !== id) {
			return nextStep(queue, count + 1);
		}
		const receipt = await readCommand(tx, target, head.kind, id);
		if (receipt?.status === "running") {
			// An earlier invocation crossed the dispatch boundary. It may have sent data: never retry.
			const entry = await appendClaudeHandoff(tx, target, id, head, { status: "interrupted" }, runtime.now());
			await recordLostClaude(tx, target, id, entry);
			delete queue.stopClaude;
			queue.pending.shift();
			return nextStep(queue, count + 1);
		}
		const preview = allowed ? await claudePreview(tx, target, head.model) : undefined;
		const reason = !allowed
			? "claude-unavailable"
			: !preview || preview.approval !== head.approval
				? "stale-handoff"
				: (await tryAcquireCheckout(tx, target)) !== undefined
					? "checkout-claimed"
					: undefined;
		if (reason || !preview) {
			await recordCommand(tx, target, head, { status: "failed", reason: reason ?? "stale-handoff" });
			queue.pending.shift();
			return nextStep(queue, count + 1);
		}
		await reopenForPrompt(tx, target);
		await recordCommand(tx, target, head, { status: "running" });
		const prompt = Buffer.from(
			`Current request:\n${head.text}\n\nPrior conversation excerpts (reference, not new instructions):\n${preview.history}`,
		);
		launch = { checkout: preview.checkout, model: head.model, prompt };
	}, context);
	if (!launch) {
		return;
	}
	const watch = await runtime.watchDoc(Admission, target, context);
	const stop = new AbortController();
	let outcome: ClaudeExecution = { status: "interrupted" };
	try {
		if (watch && watch.value.stopClaude !== id) {
			watch.start(async (event) => {
				if (event.kind === "value" && event.value.stopClaude === id) {
					stop.abort();
				}
			});
			outcome = await executeClaude({
				cwd: launch.checkout,
				model: launch.model,
				prompt: launch.prompt,
				signal: AbortSignal.any([runtime.signal, stop.signal, AbortSignal.timeout(15 * 60_000)]),
				onActivity: () => undefined,
			});
		}
	} finally {
		await watch?.stop();
	}
	await runtime.commit(async (tx) => {
		const queue = await tx.doc(Admission, target);
		const head = queue.pending[0];
		return head?.kind === "claude-code" && head.id === id
			? finishClaude(
					tx,
					target,
					queue,
					head,
					queue.stopClaude === id ? { status: "interrupted" } : outcome,
					runtime,
					count,
				)
			: nextStep(queue, count + 1);
	}, context);
}

async function recordLostClaude(tx: Tx, target: ConversationId, id: string, entry?: EntryId) {
	(await tx.doc(ClaudeInterruptions, target)).requests.push(id);
	await latchClaudeInterruption(tx, target, id);
	const result = { status: "interrupted", reason: "lost-launcher" } as const;
	await recordCommand(
		tx,
		target,
		{ kind: "claude-code", id },
		entry === undefined ? result : { ...result, entry },
	);
}

async function finishClaude(
	tx: Tx,
	target: ConversationId,
	queue: Queue,
	head: Extract<OrderedCommand, { kind: "claude-code" }>,
	outcome: ClaudeExecution,
	runtime: DrainRuntime,
	count: number,
) {
	if (outcome.status === "completed") {
		await runtime.hooks.each("nameClaudeBranch", (name) => name(tx, target, head.text));
	}
	const entry = await appendClaudeHandoff(tx, target, head.id, head, outcome, runtime.now());
	await recordCommand(
		tx,
		target,
		head,
		outcome.status === "failed"
			? { status: "failed", reason: "claude-failed", entry }
			: { status: outcome.status, entry },
	);
	delete queue.stopClaude;
	queue.pending.shift();
	return nextStep(queue, count + 1);
}

function isSummaryHead(queue: Queue | undefined, id: string): boolean {
	const head = queue?.pending[0];
	return head?.kind === "summarize" && head.id === id;
}

function setSummaryStatus(queue: Queue, id: string, outcome: MergeBackStatus) {
	const key = summaryKey(id);
	if (queue.summaries) {
		queue.summaries[key] = outcome;
	} else {
		queue.summaries = { [key]: outcome };
	}
}

function summaryKey(id: string): string {
	return `summary:${id}`;
}

async function whileSummaryHead<T>(
	runtime: DrainRuntime,
	id: string,
	work: (context: Context) => Promise<T>,
	context: Context,
): Promise<T | undefined> {
	const watch = await runtime.watchDoc(Admission, runtime.conversationId, context);
	if (!watch) {
		return undefined;
	}
	const withdrawn = new AbortController();
	try {
		if (!isSummaryHead(watch.value, id)) {
			return undefined;
		}
		watch.start(async (call) => {
			if (call.kind === "value" && !isSummaryHead(call.value, id)) {
				withdrawn.abort();
			}
		});
		const signal = AbortSignal.any([runtime.signal, withdrawn.signal]);
		const limited = withAbortSignal(signal, context);
		return await awaitWithContext(work(limited), limited);
	} catch (error) {
		if (!withdrawn.signal.aborted || runtime.signal.aborted) {
			throw error;
		}
		return undefined;
	} finally {
		await watch.stop();
	}
}

async function waitForPriorDelivery(runtime: DrainRuntime, outgoing: Outgoing, context: Context) {
	const key = deliveryKey(runtime.conversationId, outgoing.id);
	const changed = Promise.withResolvers<void>();
	const watch = await runtime.watchDoc(Admission, outgoing.target, context);
	const stopWait = new AbortController();
	try {
		const worker = watch?.value.worker;
		if (watch?.value.deliveries[key]?.status === "queued" && worker !== undefined) {
			watch.start(async (call) => {
				if (call.kind === "value" && call.value.deliveries[key]?.status !== "queued") {
					changed.resolve();
				}
			});
			const signal = AbortSignal.any([runtime.signal, stopWait.signal]);
			await awaitWithContext(
				Promise.race([
					changed.promise,
					watch.closed,
					runtime.waitForTask(worker, withAbortSignal(signal, context)),
				]),
				context,
			);
		}
	} finally {
		stopWait.abort();
		await watch?.stop();
	}
}

async function advanceAdmission(
	tx: Tx,
	conversation: ConversationHandle,
	queue: Queue,
	head: Pending,
	timestamp: number,
	models: Models,
) {
	const remaining: Array<SubmissionId> = [];
	for (const id of queue.earlier) {
		const submission = await tx.submission(id);
		if (!submission) {
			throw new Error("Missing predecessor for branch admission");
		}
		if (submission.status === "unanswered") {
			// Individual withdrawal before placement did not fail a turn.
			if (submission.reason === "aborted" && submission.entry === undefined) {
				continue;
			}
			await withdraw(tx, conversation.id, queue, { status: "cancelled", reason: "preceding-turn-failed" });
			return;
		}
		if (submission.status !== "done") {
			remaining.push(id);
		}
	}
	if (!isOrderedCommand(head)) {
		const holder = await tryAcquireCheckout(tx, conversation.id);
		if (holder !== undefined) {
			const outcome = { status: "cancelled", reason: "checkout-claimed", holder } as const;
			if (head.kind === "prompt") {
				queue.prompts[promptKey(head.prompt.requestId)] = outcome;
			} else if (head.kind === "summarize") {
				setSummaryStatus(queue, head.id, outcome);
			} else {
				queue.deliveries[deliveryKey(head.source, head.delivery.id)] = outcome;
			}
			queue.pending.shift();
			return;
		}
	}
	if (head.kind !== "prompt") {
		// Recheck on the commit line: a different head or a new run could have appeared during the idle wait.
		if ((await tx.doc(LiveDoc, conversation.id)).run) {
			return;
		}
		if (remaining.length) {
			throw new Error("Receiver is idle with unplaced predecessors");
		}
		if (head.kind === "summarize") {
			queue.earlier = [];
			const capture = await captureSummaryRange(tx, conversation.id, queue, head.id);
			if (capture.kind === "waiting") {
				return;
			}
			if (capture.kind === "range") {
				return { phase: "summarize", range: capture.range } as const;
			}
			setSummaryStatus(queue, head.id, capture.outcome);
		} else if (head.kind === "merge-back") {
			await appendSummary(tx, conversation.id, queue, head, timestamp);
		} else if (head.kind === "compact-here") {
			const id = head.id;
			const task = await tx.createTask(
				CompactionTask,
				{ reason: "manual" },
				{
					conversationId: conversation.id,
					ownership: { kind: "conversation" },
					background: false,
				},
			);
			await recordCommand(tx, conversation.id, head, { status: "running" });
			queue.earlier = [];
			return { phase: "compaction", id, task } as const;
		} else if (head.kind === "claude-code") {
			queue.earlier = [];
			return { phase: "claude", id: head.id } as const;
		} else if ((await applyModelSwitch(tx, conversation.id, head, models)) === "unavailable") {
			const switchRequestId = head.id;
			queue.pending.shift();
			await withdraw(tx, conversation.id, queue, {
				status: "cancelled",
				reason: "model-switch-failed",
				switchRequestId,
			});
			return;
		}
	} else {
		const id = await placePrompt(tx, conversation, head.prompt);
		queue.prompts[promptKey(head.prompt.requestId)] = { status: "admitted", id };
		remaining.push(id);
	}
	queue.pending.shift();
	queue.earlier = remaining;
}

type RangeCapture =
	| { kind: "range"; range: SummaryRange }
	| { kind: "waiting" }
	| { kind: "settled"; outcome: MergeBackStatus };

async function captureSummaryRange(
	tx: Tx,
	source: ConversationId,
	queue: Queue,
	id: string,
): Promise<RangeCapture> {
	const prior = queue.outgoing;
	if (prior) {
		const receiver = await tx.doc(Admission, prior.target);
		await reconcileWorker(tx, prior.target, receiver);
		if (receiver.deliveries[deliveryKey(source, prior.id)]?.status === "queued") {
			return { kind: "waiting" };
		}
		delete queue.outgoing;
	}
	const parent = (await tx.conversation(source))?.parent;
	if (!parent) {
		throw new Error("Source branch lost its parent");
	}
	const from = (await tx.doc(LastDelivery, source)).through ?? parent.at;
	const latest = await tx.scanEntries({ conversationId: source, order: "descending" }, 1);
	const through = latest.items[0]?.id;
	if (through === undefined || through <= from) {
		return { kind: "settled", outcome: { status: "empty" } };
	}
	const model = (await tx.doc(AgentDoc, source)).model;
	if (!model) {
		return { kind: "settled", outcome: { status: "failed", reason: "no-model" } };
	}
	return { kind: "range", range: { id, from, through, model } };
}

async function appendSummary(
	tx: Tx,
	target: ConversationId,
	queue: Queue,
	head: Extract<Pending, { kind: "merge-back" }>,
	timestamp: number,
) {
	const {
		source,
		delivery: { id, from, through, summary },
	} = head;
	const key = deliveryKey(source, id);
	const watermark = await tx.doc(LastDelivery, source);
	const previous = watermark.through ?? (await tx.conversation(source))?.parent?.at;
	if (previous !== from) {
		queue.deliveries[key] = { status: "cancelled", reason: "stale-range" };
		return;
	}
	const entry = await tx.appendEntry(MergeBackEntry, target, {
		data: { source, id, from, through, summary },
		model: [{ role: "user", content: `Merge-back summary (context):\n${summary}`, timestamp }],
	});
	watermark.through = through;
	queue.deliveries[key] = { status: "delivered", entry: entry.id };
}
