// Project Durable records for clients without leaking raw runtime documents or provider payloads.
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import { LiveDoc } from "@earendil-works/pi-durable";
import type { ConversationView, EntryRecord, LiveState, SubmissionRecord } from "@earendil-works/pi-durable";
import { MergeBackEntry } from "./merge-summary.ts";
import { ClaudeHandoffEntry } from "./branch-claude.ts";
import { CitedInput, GoalInput, LoopInput } from "./prompt-entries.ts";

const toolTextLimit = 16 * 1024;

/** The view contains every raw entry position, including those with no displayable messages. */
export function clientEntry(entry: EntryRecord) {
	const cited = CitedInput.is(entry) ? entry.data : undefined;
	const loop = LoopInput.is(entry) ? entry.data : undefined;
	const goal = GoalInput.is(entry) ? entry.data : undefined;
	const claude = ClaudeHandoffEntry.is(entry) ? entry.data : undefined;
	const model = (claude ? [] : (entry.model ?? [])).flatMap(
		(message, messageIndex): Array<DisplayMessage> => {
			switch (message.role) {
				case "system":
					return [];
				case "user":
					return [
						{
							role: "user",
							content:
								cited?.instruction ??
								loop?.instruction ??
								goal?.objective ??
								(typeof message.content === "string" ? message.content : textBlocks(message.content)),
						},
					];
				case "assistant": {
					const content = message.content.flatMap((block, part): Array<DisplayBlock> => {
						if (block.type === "text") {
							return [{ type: "text", text: block.text, citation: { message: messageIndex, part } }];
						}
						return block.type === "toolCall" ? [{ type: "toolCall", id: block.id, name: block.name }] : [];
					});
					return content.length ? [{ role: "assistant", content }] : [];
				}
				case "toolResult": {
					const text = textBlocks(message.content)
						.map((block) => block.text)
						.join("\n");
					return [
						{
							role: "toolResult",
							toolCallId: message.toolCallId,
							toolName: message.toolName,
							isError: message.isError,
							content: [{ type: "text", text: text.slice(0, toolTextLimit) }],
							truncated: text.length > toolTextLimit,
						},
					];
				}
				default:
					return [];
			}
		},
	);
	const merge = MergeBackEntry.is(entry) ? entry.data : undefined;
	return {
		id: entry.id,
		conversationId: entry.conversationId,
		kind: entry.kind,
		model,
		citations: cited?.citations,
		loop: loop && { scheduledAt: loop.scheduledAt, revision: loop.revision },
		goal: goal && { revision: goal.revision, turn: goal.turn },
		mergeBack: merge && { source: merge.source, from: merge.from, through: merge.through },
		...(claude && { claudeCode: { model: claude.model, text: claude.text, outcome: claude.outcome } }),
	};
}

type TextBlock = { type: "text"; text: string };
type DisplayBlock =
	| (TextBlock & { citation: { message: number; part: number } })
	| { type: "toolCall"; id: string; name: string };
type DisplayMessage =
	| { role: "user"; content: string | Array<TextBlock> }
	| { role: "assistant"; content: Array<DisplayBlock> }
	| {
			role: "toolResult";
			toolCallId: string;
			toolName: string;
			isError: boolean;
			content: Array<TextBlock>;
			truncated: boolean;
	  };

function textBlocks(blocks: ReadonlyArray<TextContent | ImageContent>) {
	return blocks.flatMap((block): Array<TextBlock> =>
		block.type === "text" ? [{ type: "text", text: block.text }] : [],
	);
}

/** A replaceable frame shared by live watch and the initial transcript snapshot. */
export function clientProgress(view: ConversationView) {
	// Durable keys its views by registered document kind, erasing the document type.
	const live = view.docs[LiveDoc.definition.kind] as LiveState | undefined;
	const generation = live?.generation;
	const busy = live?.run !== undefined;
	const failure = live?.runFailure?.reason ?? null;
	return {
		latestEntry: view.entries.at(-1)?.id ?? view.before ?? null,
		busy,
		turn: live?.run?.first ?? null,
		phase: busy ? "running" : failure === "aborted" ? "stopped" : failure ? "failed" : "idle",
		failure,
		compacting: Boolean(live?.compactions?.length),
		tools: live?.tools?.map(({ callId, name, status }) => ({ callId, name, status })) ?? [],
		generation: generation
			? {
					attempt: generation.attempt,
					text:
						generation.message?.content
							.flatMap((block) => (block.type === "text" ? [block.text] : []))
							.join("") ?? "",
				}
			: null,
	};
}

/** Expose receipt links and a known outcome, never a Durable or provider failure detail. */
export function clientSubmission(submission: SubmissionRecord) {
	const { id, conversationId, requestId, type, status, entry, answer } = submission;
	const rawReason = submission.reason;
	const reason =
		rawReason === undefined ? undefined : submissionReasons.has(rawReason) ? rawReason : "unanswered";
	return { id, conversationId, requestId, type, status, entry, answer, reason };
}

const submissionReasons = new Set([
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
	"run_failed",
	"stale",
	"abandoned",
]);
