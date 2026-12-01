// Apply a recorded Git worktree intent without adopting or deleting uncertain files.
import { lstat } from "node:fs/promises";
import type { Context } from "@earendil-works/chord/context";
import { gitInCheckout, resolveCheckout } from "./project.ts";
import { gitCommit } from "./worktree-base.ts";
import type { WorktreeBase } from "./worktree-base.ts";

export type WorktreePlan = {
	token: string;
	original: string;
	project: string;
	checkout: string;
	base: WorktreeBase;
};

/** Verify a confirmed checkout, or create a missing one for a new intent. An existing unconfirmed checkout is left alone. */
export async function applyWorktree(
	plan: WorktreePlan,
	state: "planned" | "confirmed",
	context: Context,
): Promise<void> {
	const { original, checkout, base, token } = plan;
	const before = await checkoutInfo(checkout);
	const reason = worktreeMarker(token);
	if (state === "planned" && !before) {
		await gitInCheckout(
			original,
			["worktree", "add", "--quiet", "--detach", "--lock", "--reason", reason, "--", checkout, base.commit],
			context.abortSignal,
		);
	} else if (!before) {
		throw new Error("Confirmed worktree is missing; Nest will not recreate it");
	}
	const registered = await registeredWorktree(plan, context);
	if (!registered?.includes(`locked ${reason}`) || before?.isSymbolicLink()) {
		throw new Error("Checkout is not the worktree created for this intent");
	}
	if (state === "planned" && before) {
		// Git can register and lock a worktree before checking out all of its files.
		throw new Error("Git creation was not confirmed; preserve the checkout for inspection");
	}
	const actual = await resolveCheckout(checkout);
	if (
		actual.checkout !== checkout ||
		actual.project !== plan.project ||
		(await gitCommit(checkout, "HEAD", context)) !== base.commit
	) {
		throw new Error("Provisioned worktree does not match its recorded project and base");
	}
}

export type WorktreeRemovalOutcome = "removed" | "dirty" | "unreferenced-commits";

/** The recorded Git identity cannot be confirmed, so the removal fence must remain in place. */
export class WorktreeRemovalUnverified extends Error {
	constructor() {
		super("Worktree removal could not verify the recorded checkout; inspect it before retrying");
	}
}

/** Remove only a verified, clean worktree that is not the only reference to new commits. */
export async function removeWorktree(plan: WorktreePlan, context: Context): Promise<WorktreeRemovalOutcome> {
	const { original, checkout, project, token } = plan;
	const source = await resolveCheckout(original).catch(() => undefined);
	if (source?.checkout !== original || source.project !== project) {
		throw new WorktreeRemovalUnverified();
	}
	const registered = await registeredWorktree(plan, context);
	const reason = worktreeMarker(token);
	const info = await checkoutInfo(checkout);
	if (!info && !registered) {
		return "removed";
	}
	if (!info?.isDirectory() || !registered?.includes(`locked ${reason}`)) {
		throw new WorktreeRemovalUnverified();
	}
	const actual = await resolveCheckout(checkout).catch(() => undefined);
	if (actual?.checkout !== checkout || actual.project !== project) {
		throw new WorktreeRemovalUnverified();
	}
	const blocker = await removalBlocker(plan, context);
	if (blocker) {
		return blocker;
	}
	await gitInCheckout(original, ["worktree", "unlock", "--", checkout], context.abortSignal);
	let rechecked: Exclude<WorktreeRemovalOutcome, "removed"> | undefined;
	try {
		rechecked = await removalBlocker(plan, context);
		if (!rechecked) {
			await gitInCheckout(original, ["worktree", "remove", "--", checkout], context.abortSignal);
			return "removed";
		}
	} catch (error) {
		// Relock only if Git still recognizes this same checkout. Otherwise leave recovery fail-closed.
		const remaining = await resolveCheckout(checkout).catch(() => undefined);
		if (remaining?.checkout === checkout && remaining.project === project) {
			await gitInCheckout(original, ["worktree", "lock", "--reason", reason, "--", checkout]);
		}
		throw error;
	}
	await gitInCheckout(original, ["worktree", "lock", "--reason", reason, "--", checkout]);
	return rechecked;
}

async function removalBlocker({ checkout, base }: WorktreePlan, context: Context) {
	if (await isDirty(checkout, context)) {
		return "dirty";
	}
	const head = await gitCommit(checkout, "HEAD", context);
	if (head !== base.commit) {
		// Reflogs and another detached worktree aren't durable names for commits the user wants to keep.
		const named = await gitInCheckout(
			checkout,
			[
				"--no-replace-objects",
				"for-each-ref",
				"--count=1",
				"--format=%(refname)",
				`--contains=${head}`,
				"refs/heads",
				"refs/tags",
				"refs/remotes",
			],
			context.abortSignal,
		);
		if (!named.trim()) {
			return "unreferenced-commits";
		}
	}
}

async function isDirty(checkout: string, context: Context): Promise<boolean> {
	const hidden = await gitInCheckout(checkout, ["ls-files", "-v", "-z"], context.abortSignal);
	// Git may omit edits to skip-worktree or assume-unchanged paths from status.
	if (/(?:^|\0)[Sa-z] /.test(hidden)) {
		return true;
	}
	return !!(await gitInCheckout(
		checkout,
		[
			"--no-optional-locks",
			"-c",
			"core.fsmonitor=false",
			"status",
			"--porcelain=v1",
			"-z",
			"--untracked-files=all",
			"--ignored=matching",
			"--ignore-submodules=none",
		],
		context.abortSignal,
	));
}

async function registeredWorktree(
	{ original, checkout }: WorktreePlan,
	context: Context,
): Promise<Array<string> | undefined> {
	const raw = await gitInCheckout(original, ["worktree", "list", "--porcelain", "-z"], context.abortSignal);
	return raw
		.split("\0\0")
		.map((record) => record.split("\0"))
		.find((fields) => fields[0] === `worktree ${checkout}`);
}

async function checkoutInfo(checkout: string) {
	try {
		return await lstat(checkout);
	} catch (error) {
		if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
			return undefined;
		}
		throw error;
	}
}

/** Name the Git lock owned by this worktree intent. */
export function worktreeMarker(token: string): string {
	return `nest-worktree:${token}`;
}
