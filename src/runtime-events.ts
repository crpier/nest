// Project stored Durable commits into metadata-only runtime events.
import { createHash } from "node:crypto";
import type { CommitPublication, DocumentCommitChange } from "@earendil-works/pi-durable";
import { compile, int, obj, opt, str } from "@earendil-works/pi-schema";

export type RuntimeEvent = {
	kind: string;
	atMs: number;
	seq?: number;
	conversationId?: number;
	submissionId?: number;
	heldRef?: string;
	entryId?: number;
	outcome?: string;
	attempt?: number;
	retryAtMs?: number;
	previousDaemonId?: string;
};

const open = { open: true } as const;
const liveSchema = compile(
	obj(
		{
			run: opt(obj({ first: opt(int()) }, open)),
			generation: opt(obj({ attempt: int(), retry: opt(obj({ at: int() }, open)) }, open)),
			runFailure: opt(obj({ first: opt(int()), reason: str() }, open)),
		},
		open,
	),
);
const heldStatus = compile(obj({ status: str(), id: opt(int()) }, open));
const failureReasons = new Set([
	"model_error",
	"no_model",
	"aborted",
	"reset",
	"faulted",
	"orphaned",
	"interrupted",
	"restart_limit",
	"nothing_to_answer",
	"turn_limit",
]);
const submissionReasons = new Set([...failureReasons, "withdrawn", "preceding_failure", "abandoned"]);

/** Track turn boundaries and backoff once, ignoring committed partial text updates. */
export function projectRuntimeEvents(
	publication: CommitPublication,
	active: Map<number, number>,
	backoffs: Map<number, number>,
	atMs: number,
): Array<RuntimeEvent> {
	const events: Array<RuntimeEvent> = [];
	for (const change of publication.changes) {
		if (change.type === "submission" && change.value.type === "input") {
			const value = change.value;
			const common = {
				atMs,
				seq: publication.seq,
				conversationId: value.conversationId,
				submissionId: value.id,
				entryId: value.entry,
			};
			if (value.status === "placed" || value.status === "queued") {
				events.push({ ...common, kind: "prompt_admitted" });
				if (value.status === "placed") {
					events.push({ ...common, kind: "prompt_placed" });
				}
			} else {
				const outcome =
					value.status === "done"
						? "answered"
						: submissionReasons.has(value.reason)
							? value.reason
							: "unanswered";
				events.push({ ...common, kind: "prompt_settled", outcome });
			}
			continue;
		}
		if (change.type !== "document" || change.kind !== "change" || change.conversationId === undefined) {
			continue;
		}
		const conversationId = change.conversationId;
		const common = { atMs, seq: publication.seq, conversationId };
		if (change.record.kind === "nest.branch-admission") {
			projectHeldEvents(change, common, events);
			continue;
		}
		if (change.record.kind !== "pi.live") {
			continue;
		}
		// The commit stream exposes definition-free JSON. Check only the fields retained by telemetry.
		if (!liveSchema.check(change.value)) {
			continue;
		}
		const previous = active.get(conversationId);
		const first = change.value.run?.first;
		if (previous !== first) {
			backoffs.delete(conversationId);
			if (previous !== undefined) {
				const failure = change.value.runFailure;
				const outcome =
					failure?.first === previous
						? failureReasons.has(failure.reason)
							? failure.reason
							: "failed"
						: "ended";
				events.push({ ...common, kind: "turn_ended", entryId: previous, outcome });
			}
			if (first === undefined) {
				active.delete(conversationId);
			} else {
				active.set(conversationId, first);
				events.push({ ...common, kind: "turn_started", entryId: first });
			}
		}
		const generation = change.value.generation;
		if (first !== undefined && generation?.retry && backoffs.get(conversationId) !== generation.retry.at) {
			backoffs.set(conversationId, generation.retry.at);
			events.push({
				...common,
				kind: "model_retry_scheduled",
				entryId: first,
				attempt: generation.attempt,
				retryAtMs: generation.retry.at,
			});
		} else if (!generation?.retry) {
			backoffs.delete(conversationId);
		}
	}
	return events;
}

function projectHeldEvents(
	change: Extract<DocumentCommitChange, { kind: "change" }>,
	common: { atMs: number; seq: number; conversationId: number },
	events: Array<RuntimeEvent>,
): void {
	const prompts = change.value.prompts;
	// A publication contains definition-free JSON. Inspect just the receipt status, never queued contents.
	if (prompts === null || typeof prompts !== "object" || Array.isArray(prompts)) {
		return;
	}
	const keys = new Set<string>();
	let replaced = !change.ops.length;
	for (const op of change.ops) {
		if (op[0] === "r" || (op[1][0] === "prompts" && op[1].length === 1)) {
			replaced = true;
			break;
		}
		if (op[1][0] === "prompts" && typeof op[1][1] === "string") {
			keys.add(op[1][1]);
		}
	}
	for (const key of replaced ? Object.keys(prompts) : keys) {
		const value = prompts[key];
		if (!heldStatus.check(value)) {
			continue;
		}
		const heldRef = createHash("sha256")
			.update(`${common.conversationId}:`)
			.update(key)
			.digest("hex")
			.slice(0, 32);
		if (value.status === "queued") {
			events.push({ ...common, kind: "prompt_held", heldRef });
		} else if (value.status === "admitted" && value.id !== undefined) {
			events.push({ ...common, kind: "held_prompt_promoted", heldRef, submissionId: value.id });
		} else if (value.status === "cancelled") {
			events.push({ ...common, kind: "held_prompt_cancelled", heldRef });
		}
	}
}
