// Select and pin a Git worktree base without changing the original checkout.
import type { Context } from "@earendil-works/chord/context";
import { gitInCheckout } from "./project.ts";

export type NamedBase =
	| { kind: "local"; branch: string }
	| { kind: "remote"; remote: string; branch: string };
export type WorktreeBase =
	| { reason: "local-only"; commit: string }
	| { reason: "explicit-local"; commit: string; ref: string }
	| { reason: "remote-default" | "explicit-remote"; commit: string; remote: string; ref: string };

/** Resolve the request override or saved base; only a repository with no remotes uses local HEAD by default. */
export async function resolveWorktreeBase(
	checkout: string,
	ticket: string,
	bases: { saved?: NamedBase; requested?: NamedBase },
	context: Context,
): Promise<WorktreeBase> {
	const explicit = bases.requested ?? bases.saved;
	if (explicit) {
		const ref = `refs/heads/${explicit.branch}`;
		if (explicit.kind === "local") {
			await gitInCheckout(checkout, ["check-ref-format", ref], context.abortSignal);
			return { reason: "explicit-local", ref, commit: await gitCommit(checkout, ref, context) };
		}
		const remotes = await configuredRemotes(checkout, context);
		if (!remotes.includes(explicit.remote)) {
			throw new Error(`Unknown Git remote: ${explicit.remote}`);
		}
		const commit = await fetchWorktreeBase(checkout, { remote: explicit.remote, ref }, ticket, context);
		return { reason: "explicit-remote", remote: explicit.remote, ref, commit };
	}
	const selected = await discoverDefaultBase(checkout, context);
	if (!selected) {
		return { reason: "local-only", commit: await gitCommit(checkout, "HEAD", context) };
	}
	const commit = await fetchWorktreeBase(checkout, selected, ticket, context);
	return { reason: "remote-default", ...selected, commit };
}

/** Read a default only when there is one configured remote and it advertises a branch for HEAD. */
export async function discoverDefaultBase(checkout: string, context: Context) {
	const remotes = await configuredRemotes(checkout, context);
	if (!remotes.length) {
		return undefined;
	}
	if (remotes.length !== 1) {
		throw new Error("Multiple Git remotes; choose an explicit worktree base");
	}
	const [remote] = remotes;
	const advertised = await gitInCheckout(
		checkout,
		["ls-remote", "--symref", "--exit-code", "--", remote, "HEAD"],
		context.abortSignal,
	);
	const ref = /^ref: (refs\/heads\/[^\t\n]+)\tHEAD$/m.exec(advertised)?.[1];
	if (!ref || !/^[a-f0-9]+\tHEAD$/m.test(advertised)) {
		throw new Error(`Cannot verify the default branch for Git remote ${remote}`);
	}
	return { remote, ref };
}

/** Pin a fetched branch without writing FETCH_HEAD, tags, or configured tracking refs. */
export async function fetchWorktreeBase(
	checkout: string,
	base: { remote: string; ref: string },
	ticket: string,
	context: Context,
): Promise<string> {
	const pin = `refs/nest/worktree/${ticket}`;
	await gitInCheckout(checkout, ["check-ref-format", base.ref], context.abortSignal);
	await gitInCheckout(checkout, ["check-ref-format", pin], context.abortSignal);
	await gitInCheckout(
		checkout,
		["fetch", "--no-tags", "--no-write-fetch-head", "--refmap=", "--", base.remote, `+${base.ref}:${pin}`],
		context.abortSignal,
	);
	return gitCommit(checkout, pin, context);
}

/** Resolve an exact ref or commit as a Git commit without checking it out. */
export async function gitCommit(checkout: string, revision: string, context: Context): Promise<string> {
	return (
		await gitInCheckout(
			checkout,
			["rev-parse", "--verify", "--end-of-options", `${revision}^{commit}`],
			context.abortSignal,
		)
	).trimEnd();
}

async function configuredRemotes(checkout: string, context: Context) {
	return (await gitInCheckout(checkout, ["remote"], context.abortSignal))
		.trimEnd()
		.split("\n")
		.filter(Boolean);
}
