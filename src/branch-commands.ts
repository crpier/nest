// Receipts and execution for commands that take one position in a branch's follow-up order.
import { createHash } from "node:crypto";
import { AgentDoc, CompactionEntry, configure, defineDoc, defineDocFamily } from "@earendil-works/pi-durable";
import type {
	CompactionResult,
	ConversationId,
	EntryId,
	ModelRef,
	SubmissionRecord,
	TaskOutcome,
	Tx,
} from "@earendil-works/pi-durable";
import type { Models } from "@earendil-works/pi-ai/models";
import type { ClaudeHandoff } from "./branch-claude.ts";

export type OrderedCommand =
	| { kind: "switch-model"; id: string; model: ModelRef }
	| { kind: "compact-here"; id: string }
	| ({ kind: "claude-code"; id: string } & ClaudeHandoff);
export type CompactionOutcome =
	| { status: "compacted"; entry: EntryId }
	| { status: "empty" | "stale" | "failed" | "cancelled" | "no-completed-turn" };
export type CommandCancellation =
	| "stopped"
	| "preceding-turn-failed"
	| "admission-interrupted"
	| "model-switch-failed";
type Warning = "uncompacted-context";
type Status =
	| { status: "queued"; warning?: Warning }
	| { status: "running" }
	| { status: "applied"; model: ModelRef; warning?: Warning }
	| {
			status: "failed";
			reason:
				| "model-unavailable"
				| "stale-handoff"
				| "checkout-claimed"
				| "claude-unavailable"
				| "claude-failed";
			entry?: EntryId;
	  }
	| { status: "completed"; entry: EntryId }
	| { status: "interrupted"; entry?: EntryId; reason?: "lost-launcher"; acknowledged?: true }
	| { status: "cancelled"; reason: CommandCancellation }
	| CompactionOutcome;

const Receipt = defineDocFamily<{ selected?: ModelRef; handoff?: string; result?: Status }, null>({
	kind: "nest.branch-command",
	version: 1,
	scope: "conversation",
	family: true,
	history: "latest",
	fork: "initial",
	initial: () => ({}),
	checkpointWhen: () => false,
});

const ModelOverride = defineDoc<{ original?: ModelRef }>({
	kind: "nest.model-override",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({}),
	checkpointWhen: () => false,
});

/** Accept the configured bootstrap model on reopen without overwriting an explicit branch switch. */
export async function matchesStartupModel(tx: Tx, branch: ConversationId, requested: ModelRef) {
	return (
		sameModel((await tx.doc(AgentDoc, branch)).model, requested) ||
		sameModel((await tx.doc(ModelOverride, branch)).original, requested)
	);
}

/** Reject an invalid model selection or a conflicting retry without taking a queue position. */
export class ModelSwitchError extends Error {
	readonly code: "model_switch_conflict" | "model_unavailable" | "claude_handoff_conflict";
	constructor(code: ModelSwitchError["code"], message: string) {
		super(message);
		this.code = code;
	}
}

/** Reserve the first receipt, or return the original status for an identical retry. */
export async function reserveCommand(
	tx: Tx,
	branch: ConversationId,
	command: OrderedCommand,
	models?: Models,
) {
	const receipt = await tx.doc(Receipt, branch, key(command.kind, command.id), null);
	const handoff =
		command.kind === "claude-code"
			? createHash("sha256")
					.update(JSON.stringify([command.model, command.approval, command.text]))
					.digest("hex")
			: undefined;
	if (receipt.result) {
		// An explicit cancellation can seal an ID before its original POST arrives.
		if (
			handoff !== undefined &&
			receipt.handoff !== handoff &&
			!(
				receipt.handoff === undefined &&
				receipt.result.status === "cancelled" &&
				"reason" in receipt.result &&
				receipt.result.reason === "stopped"
			)
		) {
			throw new ModelSwitchError(
				"claude_handoff_conflict",
				"Request ID already selects a different Claude Code handoff",
			);
		}
		if (command.kind === "switch-model" && !sameModel(receipt.selected, command.model)) {
			throw new ModelSwitchError("model_switch_conflict", "Request ID already selects a different model");
		}
		return { replay: true, result: copyStatus(receipt.result) };
	}
	const result: Status = { status: "queued" };
	if (command.kind === "switch-model") {
		const { model } = command;
		if (!models?.getModel(model.provider, model.modelId)) {
			throw new ModelSwitchError("model_unavailable", "The exact model is not in Nest's configured catalog");
		}
		receipt.selected = { ...model };
		if (
			!sameModel((await tx.doc(AgentDoc, branch)).model, model) &&
			(await hasUncompactedContext(tx, branch))
		) {
			result.warning = "uncompacted-context";
		}
	}
	if (handoff !== undefined) {
		receipt.handoff = handoff;
	}
	receipt.result = result;
	return { replay: false, result };
}

/** Read a saved status without starting or rescheduling work. */
export async function readCommand(tx: Tx, branch: ConversationId, kind: OrderedCommand["kind"], id: string) {
	const { result } = await tx.doc(Receipt, branch, key(kind, id), null);
	return result && copyStatus(result);
}

/** Save the outcome on the same commit as removing or advancing the queue head. */
export async function recordCommand(
	tx: Tx,
	branch: ConversationId,
	command: Pick<OrderedCommand, "kind" | "id">,
	result: Status,
) {
	(await tx.doc(Receipt, branch, key(command.kind, command.id), null)).result = result;
}

/** Apply the exact selected model, or report that it disappeared since admission. */
export async function applyModelSwitch(
	tx: Tx,
	branch: ConversationId,
	command: Extract<OrderedCommand, { kind: "switch-model" }>,
	models: Models,
) {
	const { model } = command;
	if (!models.getModel(model.provider, model.modelId)) {
		await recordCommand(tx, branch, command, { status: "failed", reason: "model-unavailable" });
		return "unavailable";
	}
	const result: Status = { status: "applied", model: { ...model } };
	const previous = (await tx.doc(AgentDoc, branch)).model;
	if (!sameModel(previous, model)) {
		if (await hasUncompactedContext(tx, branch)) {
			result.warning = "uncompacted-context";
		}
		const override = await tx.doc(ModelOverride, branch);
		if (!override.original && previous) {
			override.original = { ...previous };
		}
		await configure(tx, branch, { model: { ...model } });
	}
	await recordCommand(tx, branch, command, result);
	return "applied";
}

/** Project the native compaction task and its separate summary write to a client receipt. */
export function compactionOutcome(
	outcome: TaskOutcome<CompactionResult>,
	write: SubmissionRecord | undefined,
): CompactionOutcome {
	if (outcome.status !== "completed") {
		return { status: outcome.status === "aborted" ? "cancelled" : "failed" };
	}
	if (outcome.result.submissionId === undefined) {
		return { status: "empty" };
	}
	if (write?.type === "write" && write.status === "done") {
		return { status: "compacted", entry: write.entry };
	}
	return { status: write?.reason === "stale" ? "stale" : "failed" };
}

function key(kind: OrderedCommand["kind"], id: string) {
	return `${kind}:${id}`;
}

function copyStatus(status: Status): Status {
	return status.status === "applied" ? { ...status, model: { ...status.model } } : { ...status };
}

function sameModel(a: ModelRef | undefined, b: ModelRef) {
	return a?.provider === b.provider && a.modelId === b.modelId;
}

async function hasUncompactedContext(tx: Tx, branch: ConversationId) {
	const head = await tx.latestHeadMarker(branch);
	// Bound the read: a long span of passive entries is uncertainty, not proof of empty context.
	const page = await tx.scanEntries({ conversationId: branch, minEntryId: head?.id }, 24);
	for (const entry of page.items) {
		if (CompactionEntry.is(entry)) {
			return false;
		}
		if (entry.model?.some(({ role }) => role !== "system")) {
			return true;
		}
	}
	return page.next !== undefined;
}
