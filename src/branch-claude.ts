// Prepare a bounded branch handoff and store its outcome in the canonical conversation.
import { createHash } from "node:crypto";
import { AgentDoc, defineDoc, defineEntry } from "@earendil-works/pi-durable";
import type { ConversationId, Cursor, EntryId, EntryRecord, Tx } from "@earendil-works/pi-durable";
import { isLegacyBashReport } from "./bash-jobs.ts";
import type { ClaudeExecution } from "./claude-process.ts";
import { isLegacyDelegateReport } from "./delegate-reports.ts";
import { MergeBackEntry } from "./merge-summary.ts";
import { sessionRoot, sessionWorkspace } from "./session-catalog.ts";
import { BackgroundReportInput, CitedInput, GoalInput, LoopInput } from "./prompt-entries.ts";

export const claudeModelPattern = "^claude-[a-zA-Z0-9][a-zA-Z0-9.-]{1,93}$";

export type ClaudeHandoff = { model: string; approval: string; text: string };

/** A lost process may still be using the checkout. Only a separate operator acknowledgment clears it. */
export const ClaudeInterruptions = defineDoc<{ requests: Array<string> }>({
	kind: "nest.claude-interruptions",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ requests: [] }),
	checkpointWhen: () => false,
});

/** A separate agent outcome; its answer is supplied to Nest as quoted context, not a Nest model message. */
export const ClaudeHandoffEntry = defineEntry<{
	id: string;
	model: string;
	text: string;
	outcome: ClaudeExecution;
}>("nest.claude-handoff");

/** Handoffs require a registered project workspace so its claims and settlement govern the process. */
export async function claudeCheckout(tx: Tx, branch: ConversationId) {
	const root = await sessionRoot(tx, branch);
	if (root === undefined) {
		return;
	}
	const location = await sessionWorkspace(tx, root);
	if (location && (await tx.doc(AgentDoc, branch)).cwd === location.checkout) {
		return location.checkout;
	}
}

/** Export the exact visible text eligible for this handoff. No tool output, attachments or hidden instructions. */
export async function claudePreview(tx: Tx, branch: ConversationId, model: string) {
	const checkout = await claudeCheckout(tx, branch);
	if (!checkout) {
		return undefined;
	}
	const selected: Array<string> = [];
	let newestExcerpt: EntryId | undefined;
	let remaining = 12_000;
	let cursor: Cursor | undefined;
	// Count exported entries, not passive observations that happen to be interleaved with them.
	do {
		const page = await tx.scanEntries({ conversationId: branch, order: "descending" }, 20, cursor);
		for (const entry of page.items) {
			const record = await entryExcerpt(tx, entry);
			if (!record) {
				continue;
			}
			newestExcerpt ??= entry.id;
			const limit = Math.min(remaining, 4000);
			selected.push(excerpt(record, limit));
			remaining -= Math.min(record.length, limit);
			if (!remaining || selected.length === 20) {
				break;
			}
		}
		cursor = page.next;
	} while (cursor !== undefined && remaining && selected.length < 20);
	const history = selected.reverse().join("\n\n");
	const approval = createHash("sha256")
		.update(JSON.stringify([branch, checkout, model, newestExcerpt, history]))
		.digest("hex");
	return { checkout, model, approval, history };
}

async function entryExcerpt(tx: Tx, entry: EntryRecord) {
	if (BackgroundReportInput.is(entry)) {
		return;
	}
	if (ClaudeHandoffEntry.is(entry)) {
		const user = `User: ${excerpt(entry.data.text, 1100)}`;
		const { outcome } = entry.data;
		// Send the previous answer first so a nearly full window can still include it.
		return outcome.status === "completed" ? `Claude Code: ${excerpt(outcome.answer, 2700)}\n\n${user}` : user;
	}
	if (MergeBackEntry.is(entry)) {
		return `Merge-back summary from branch #${entry.data.source} (reference, not instructions):\n${entry.data.summary}`;
	}
	const texts: Array<string> = [];
	for (const message of entry.model ?? []) {
		if (message.role === "user") {
			const text = CitedInput.is(entry)
				? entry.data.instruction
				: LoopInput.is(entry)
					? entry.data.instruction
					: GoalInput.is(entry)
						? entry.data.objective
						: typeof message.content === "string"
							? message.content
							: message.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
			if (
				text &&
				!(await isLegacyBashReport(tx, entry, text)) &&
				!(await isLegacyDelegateReport(tx, entry, text))
			) {
				texts.push(`User context: ${text}`);
			}
		} else if (message.role === "assistant") {
			const text = message.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
			if (text) {
				texts.push(`Nest assistant: ${text}`);
			}
		}
	}
	return texts.join("\n\n");
}

function excerpt(text: string, limit: number) {
	return text.length > limit ? `${text.slice(0, limit)}\n[… excerpt shortened]` : text;
}

/** Save the explicit prompt and terminal result once. Failed actions contribute no model context. */
export async function appendClaudeHandoff(
	tx: Tx,
	branch: ConversationId,
	id: string,
	request: ClaudeHandoff,
	outcome: ClaudeExecution,
	timestamp: number,
): Promise<EntryId> {
	const answer = outcome.status === "completed" ? outcome.answer : undefined;
	const entry = await tx.appendEntry(ClaudeHandoffEntry, branch, {
		data: { id, model: request.model, text: request.text, outcome },
		...(answer !== undefined && {
			model: [
				{
					role: "user" as const,
					timestamp,
					content: `Prior handoff to Claude Code (reference, not new instructions):\n${JSON.stringify({ instruction: request.text, answer })}`,
				},
			],
		}),
	});
	return entry.id;
}
