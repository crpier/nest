// Choose shared or provisioned session creation from the stored project policy.
import { randomUUID } from "node:crypto";
import { lstat, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import type { AgentChange, ConversationId, Harness } from "@earendil-works/pi-durable";
import type { CheckoutLocation } from "./project.ts";
import { enableProjectClaims } from "./project-claim-policy.ts";
import {
	ProjectClaims,
	ProjectSessionRequestConflict,
	SessionCatalog,
	WorktreeRequired,
} from "./session-catalog.ts";
import type { NamedBase, WorktreeBase } from "./worktree-base.ts";
import { WorktreeProvisioning } from "./worktree-provisioning.ts";
import type { ProvisionState } from "./worktree-provisioning.ts";
import { WorktreeRemoval } from "./worktree-removal.ts";

type Creation = { requestId: string; base?: NamedBase };

/** Report provisioning failures at the adapter boundary without exposing Git credentials in stderr. */
export class ProjectProvisionError extends Error {
	constructor(stage: "base" | "checkout", cause: unknown) {
		super(
			stage === "base"
				? "Could not resolve and pin the requested worktree base"
				: "Could not confirm and register the linked worktree",
			{ cause },
		);
	}
}

/** Apply project policy from both the daemon and embedded callers. */
export class ProjectRuntime {
	readonly #harness: Harness;
	readonly #directory: string;
	readonly #agent: AgentChange;
	readonly #provision: WorktreeProvisioning;
	readonly #removal: WorktreeRemoval;
	readonly sessions: SessionCatalog;

	constructor(harness: Harness, dataDirectory: string, agent: AgentChange) {
		this.#harness = harness;
		this.#directory = join(dataDirectory, "worktrees");
		this.#agent = agent;
		this.#provision = new WorktreeProvisioning(harness, agent);
		this.#removal = new WorktreeRemoval(harness);
		this.sessions = new SessionCatalog(harness);
	}

	/** Read whether new sessions use the selected checkout or require a new worktree. */
	async checkoutPolicy(
		location: CheckoutLocation,
		context: Context,
	): Promise<{ mode: "shared" | "worktree"; base: NamedBase | null }> {
		const policy = await this.#harness.snapshot(ProjectClaims, location.project, context);
		return { mode: policy?.enabled ? "worktree" : "shared", base: policy?.base ?? null };
	}

	/** Enable checkout claims without taking existing claims away from running sessions. */
	enableClaims(location: CheckoutLocation, context: Context) {
		return enableProjectClaims(this.#harness, location.project, context);
	}

	/** Save the project's named base or restore remote-default discovery. */
	async setDefaultBase(location: CheckoutLocation, base: NamedBase | null, context: Context): Promise<void> {
		await this.#harness.commit(async (tx) => {
			const policy = await tx.doc(ProjectClaims, location.project, null);
			if (base) {
				policy.base = base;
			} else {
				delete policy.base;
			}
		}, context);
	}

	/** Create a session in the selected checkout, or provision a private linked worktree when claims require one. */
	async createSession(location: CheckoutLocation, request: Creation, context: Context) {
		try {
			// Look up prior shared receipts before applying today's project policy.
			return await this.sessions.createProjectSession(location, this.#agent, context, request);
		} catch (error) {
			// oxlint-disable-next-line @nkzw/no-instanceof
			if (!(error instanceof WorktreeRequired)) {
				throw error;
			}
		}
		const id = provisionId(location, request.requestId);
		const provision =
			(await this.#provision.status(id, context)) ?? (await this.#plan(id, location, request, context));
		const { plan } = provision;
		if (plan.original !== location.checkout) {
			throw new ProjectSessionRequestConflict("another-checkout");
		}
		if (request.base && !matchesBase(plan.base, request.base)) {
			throw new ProjectSessionRequestConflict("different-base");
		}
		let session: ConversationId;
		if (provision.phase === "registered") {
			session = provision.session;
		} else {
			// A configuration change does not move a checkout from its recorded plan.
			await checkWorktreeDirectory(dirname(plan.checkout));
			session = await this.#provision.register(id, context).catch((error: unknown) => {
				throw new ProjectProvisionError("checkout", error);
			});
		}
		return { id: session, checkout: plan.checkout, base: plan.base };
	}

	async #plan(
		id: string,
		location: CheckoutLocation,
		request: Creation,
		context: Context,
	): Promise<ProvisionState> {
		const latest = await this.#harness.snapshot(ProjectClaims, location.project, context);
		await mkdir(this.#directory, { recursive: true, mode: 0o700 });
		await checkWorktreeDirectory(this.#directory);
		return this.#provision
			.plan(
				{
					id,
					original: location.checkout,
					checkout: join(this.#directory, randomUUID()),
					saved: latest?.base,
					requested: request.base,
				},
				context,
			)
			.catch((error: unknown) => {
				throw new ProjectProvisionError("base", error);
			});
	}

	/** Remove an explicitly selected, settled Nest worktree without deleting its conversation history. */
	removeWorktree(session: ConversationId, context: Context) {
		return this.#removal.remove(session, context);
	}

	/** Inspect or diagnose a provisioning request without applying filesystem changes. */
	provisionStatus(location: CheckoutLocation, requestId: string, context: Context) {
		return this.#provision.status(provisionId(location, requestId), context);
	}
}

async function checkWorktreeDirectory(directory: string): Promise<void> {
	const dir = await lstat(directory);
	if (!dir.isDirectory() || dir.uid !== process.getuid?.() || (dir.mode & 0o077) !== 0) {
		throw new Error("Nest worktree storage must be a private directory owned by the current user");
	}
}

function matchesBase(base: WorktreeBase, requested: NamedBase): boolean {
	const ref = `refs/heads/${requested.branch}`;
	return requested.kind === "local"
		? base.reason === "explicit-local" && base.ref === ref
		: "remote" in base && base.remote === requested.remote && base.ref === ref;
}

function provisionId(location: CheckoutLocation, id: string): string {
	return `project:${JSON.stringify([location.project, id])}`;
}
