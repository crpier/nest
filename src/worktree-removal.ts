// Gate new admissions before explicit removal, and keep session history after Git removes the checkout.
import type { Context } from "@earendil-works/chord/context";
import type { ConversationId, Harness, Tx } from "@earendil-works/pi-durable";
import { BashJobs } from "./bash-jobs.ts";
import { ClaudeInterruptions } from "./branch-claude.ts";
import { hasPendingAdmission } from "./branch-admission.ts";
import { CheckoutClaim } from "./checkout-claims.ts";
import { Delegate } from "./delegate-reports.ts";
import { sessionMembers, sessionRoot } from "./session-catalog.ts";
import { Settlement } from "./settlement-state.ts";
import { removeWorktree } from "./worktree-checkout.ts";
import type { WorktreePlan, WorktreeRemovalOutcome } from "./worktree-checkout.ts";
import { ProvisionedCheckout } from "./worktree-provisioning.ts";

export type RemovalResult =
	| { status: "not-provisioned" | "busy" | WorktreeRemovalOutcome }
	| { status: "claimed"; holder: ConversationId };

/** Remove only a Nest-provisioned checkout with no holder or unsettled work. */
export class WorktreeRemoval {
	readonly #harness: Harness;
	readonly #running = new Map<ConversationId, Promise<RemovalResult>>();

	constructor(harness: Harness) {
		this.#harness = harness;
	}

	/** Retry the recorded removal without ever using a different checkout. */
	async remove(session: ConversationId, context: Context): Promise<RemovalResult> {
		const root = await this.#harness.commit(async (tx) => {
			if (await tx.conversation(session)) {
				return sessionRoot(tx, session);
			}
		}, context);
		if (root === undefined) {
			return { status: "not-provisioned" };
		}
		const existing = this.#running.get(root);
		if (existing) {
			return existing;
		}
		const removal = this.#remove(root, context).finally(() => this.#running.delete(root));
		this.#running.set(root, removal);
		return removal;
	}

	async #remove(root: ConversationId, context: Context): Promise<RemovalResult> {
		const reserved = await this.#harness.commit((tx) => reserveRemoval(tx, root), context);
		if (reserved.status !== "reserved") {
			return reserved;
		}
		const { plan } = reserved;
		// If Git or the daemon stops here, retry must verify the worktree again before touching files.
		const outcome = await removeWorktree(plan, context);
		return this.#harness.commit(async (tx) => {
			const claim = await tx.doc(CheckoutClaim, plan.checkout, null);
			if (outcome === "removed") {
				claim.removal = "removed";
			} else {
				delete claim.removal;
			}
			return { status: outcome };
		}, context);
	}
}

async function reserveRemoval(
	tx: Tx,
	root: ConversationId,
): Promise<RemovalResult | { status: "reserved"; plan: WorktreePlan }> {
	const { plan } = await tx.doc(ProvisionedCheckout, root);
	if (!plan) {
		return { status: "not-provisioned" };
	}
	const claim = await tx.doc(CheckoutClaim, plan.checkout, null);
	if (claim.removal === "removed") {
		return { status: "removed" };
	}
	if (claim.holder !== undefined) {
		return { status: "claimed", holder: claim.holder };
	}
	if ((await tx.doc(Settlement, root)).active) {
		return { status: "busy" };
	}
	for (const branch of await sessionMembers(tx, root)) {
		if (
			(await hasPendingAdmission(tx, branch)) ||
			(await tx.doc(ClaudeInterruptions, branch)).requests.length
		) {
			return { status: "busy" };
		}
		const { jobs } = await tx.doc(BashJobs, branch);
		if (
			Object.values(jobs).some(
				(job) => job.state === "running" || (job.state === "interrupted" && !job.acknowledged),
			)
		) {
			return { status: "busy" };
		}
		const delegate = await tx.doc(Delegate, branch);
		if (
			delegate.cancellation?.status === "draining" ||
			Object.values(delegate.reports).some((report) => report.status === "waiting")
		) {
			return { status: "busy" };
		}
	}
	claim.removal = "removing";
	return { status: "reserved", plan: { ...plan, base: { ...plan.base } } };
}
