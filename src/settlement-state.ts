// Store the session-wide gate and track the turn receipts that were ahead of it.
import { defineDoc } from "@earendil-works/pi-durable";
import type { ConversationId, SubmissionId, Tx } from "@earendil-works/pi-durable";
import { sessionRoot } from "./session-catalog.ts";

export type Predecessors = {
	branch: ConversationId;
	submitted: Array<SubmissionId>;
	held: Array<string>;
	claude?: Array<string>;
	oldJobs: Array<string>;
	oldDelegateReports?: Array<string>;
};
export type ClaudeSettlementBlocker = { branch: ConversationId; handoff: string };

export type SettlementStatus =
	| { status: "waiting" }
	| { status: "interrupted"; branch: ConversationId; job: string }
	| ({ status: "claude-interrupted" } & ClaudeSettlementBlocker)
	| { status: "cancelled"; reason: "stopped" | "turn-failed" | "worker-failed" }
	| { status: "settled" };

export type SettlementCutoff = {
	id: string;
	earlier: Array<Predecessors>;
	stopped?: true;
	claudeInterruptions?: Array<ClaudeSettlementBlocker>;
};

export const Settlement = defineDoc<{
	settled?: true;
	active?: SettlementCutoff;
	outcomes: Record<string, SettlementStatus>;
}>({
	kind: "nest.session-settlement",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ outcomes: {} }),
	checkpointWhen: () => false,
});

/** Latch a loss on the active cutoff before a separate acknowledgment can clear it from the branch. */
export async function latchClaudeInterruption(tx: Tx, branch: ConversationId, handoff: string) {
	const root = await sessionRoot(tx, branch);
	if (root === undefined) {
		return;
	}
	const { active } = await tx.doc(Settlement, root);
	if (active) {
		(active.claudeInterruptions ??= []).push({ branch, handoff });
	}
}

/** Reopen a settled session when a new prompt actually reaches admission. */
export async function reopenForPrompt(tx: Tx, branch: ConversationId) {
	const root = await sessionRoot(tx, branch);
	if (root !== undefined) {
		delete (await tx.doc(Settlement, root)).settled;
	}
}

/** Tell admission whether a request would cross an outstanding session cutoff. */
export async function hasSettlementCutoff(tx: Tx, branch: ConversationId): Promise<boolean> {
	const root = await sessionRoot(tx, branch);
	return root !== undefined && !!(await tx.doc(Settlement, root)).active;
}
