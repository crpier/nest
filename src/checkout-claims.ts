// Store project claim mode and transact checkout ownership on the prompt admission line.
import { defineDocFamily } from "@earendil-works/pi-durable";
import type { ConversationId, Tx } from "@earendil-works/pi-durable";
import { ProjectClaims, sessionRoot, sessionWorkspace } from "./session-catalog.ts";

/** Store checkout ownership and its removal gate on the same document. */
export const CheckoutClaim = defineDocFamily<
	{ holder?: ConversationId; removal?: "removing" | "removed" },
	null
>({
	kind: "nest.checkout-claim",
	version: 1,
	scope: "session",
	family: true,
	initial: () => ({}),
	checkpointWhen: () => false,
});

/** The selected checkout is currently claimed by another Nest session. */
export class CheckoutClaimConflict extends Error {
	readonly holder: ConversationId;

	constructor(holder: ConversationId) {
		super(`Checkout claimed by session ${holder}`);
		this.holder = holder;
	}
}

/** Admission cannot start while a Nest-owned worktree is being removed or after removal. */
export class WorktreeUnavailable extends Error {
	constructor() {
		super("The session worktree is being removed or has been removed");
	}
}

/** Reject operations that would schedule new work for a worktree marked for removal. */
export async function assertWorkspaceAvailable(tx: Tx, root: ConversationId): Promise<void> {
	const location = await sessionWorkspace(tx, root);
	if (location && (await tx.doc(CheckoutClaim, location.checkout, null)).removal) {
		throw new WorktreeUnavailable();
	}
}

/** Claim the branch's checkout for its whole session if the project opted in. */
export async function acquireCheckout(tx: Tx, branch: ConversationId): Promise<void> {
	const holder = await tryAcquireCheckout(tx, branch);
	if (holder !== undefined) {
		throw new CheckoutClaimConflict(holder);
	}
}

/** Acquire ownership or return the conflicting holder without throwing across a durable worker. */
export async function tryAcquireCheckout(
	tx: Tx,
	branch: ConversationId,
): Promise<ConversationId | undefined> {
	const root = await sessionRoot(tx, branch);
	if (root === undefined) {
		return;
	}
	const location = await sessionWorkspace(tx, root);
	if (!location) {
		return;
	}
	const claim = await tx.doc(CheckoutClaim, location.checkout, null);
	if (claim.removal) {
		throw new WorktreeUnavailable();
	}
	if (!(await tx.doc(ProjectClaims, location.project, null)).enabled) {
		return;
	}
	if (claim.holder !== undefined && claim.holder !== root) {
		return claim.holder;
	}
	claim.holder = root;
	return undefined;
}

/** Automatic work may use a shared checkout or a claim the session already holds. */
export async function canUseCheckoutWithoutAcquiring(tx: Tx, branch: ConversationId): Promise<boolean> {
	const root = await sessionRoot(tx, branch);
	if (root === undefined) {
		return false;
	}
	const location = await sessionWorkspace(tx, root);
	if (!location) {
		return true;
	}
	const claim = await tx.doc(CheckoutClaim, location.checkout, null);
	return (
		!claim.removal &&
		(claim.holder === root || !(await tx.doc(ProjectClaims, location.project, null)).enabled)
	);
}

/** Release ownership only when it still belongs to the session being settled. */
export async function releaseCheckout(tx: Tx, root: ConversationId): Promise<void> {
	const location = await sessionWorkspace(tx, root);
	if (location) {
		const claim = await tx.doc(CheckoutClaim, location.checkout, null);
		if (claim.holder === root) {
			delete claim.holder;
		}
	}
}
