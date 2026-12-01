// Persist provisioning boundaries so a retry keeps the same checkout, commit, and session.
import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import { configure, defineDoc, defineDocFamily } from "@earendil-works/pi-durable";
import type { AgentChange, ConversationId, Harness, ModelRef } from "@earendil-works/pi-durable";
import { acquireCheckout } from "./checkout-claims.ts";
import { resolveCheckout } from "./project.ts";
import { recordProjectSession } from "./session-catalog.ts";
import { resolveWorktreeBase } from "./worktree-base.ts";
import type { NamedBase } from "./worktree-base.ts";
import { applyWorktree } from "./worktree-checkout.ts";
import type { WorktreePlan } from "./worktree-checkout.ts";

type Request = {
	id: string;
	original: string;
	checkout: string;
	saved?: NamedBase;
	requested?: NamedBase;
	model?: ModelRef;
};
type ReadyPlan = WorktreePlan & { model?: ModelRef };
export type ProvisionState =
	| { phase: "planned"; plan: ReadyPlan }
	| { phase: "confirmed"; plan: ReadyPlan }
	| { phase: "registered"; plan: ReadyPlan; session: ConversationId };

/** Keep the registered Git identity for explicit removal without consulting request IDs. */
export const ProvisionedCheckout = defineDoc<{ plan?: WorktreePlan }>({
	kind: "nest.provisioned-checkout",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({}),
	checkpointWhen: () => false,
});

const Provisions = defineDocFamily<{ state?: ProvisionState }, null>({
	kind: "nest.worktree-intent",
	version: 1,
	scope: "session",
	family: true,
	initial: () => ({}),
	checkpointWhen: () => false,
});

/** Drive the durable Git intent, filesystem confirmation, and session registration phases. */
export class WorktreeProvisioning {
	readonly #harness: Harness;
	readonly #agent: AgentChange;
	readonly #planning = new Map<string, Promise<ProvisionState>>();
	readonly #confirming = new Map<string, Promise<ProvisionState>>();

	constructor(harness: Harness, agent: AgentChange = {}) {
		this.#harness = harness;
		this.#agent = agent;
	}

	/** Pick a base once per durable intent; retries return the recorded destination and base. */
	plan(request: Request, context: Context): Promise<ProvisionState> {
		return share(this.#planning, request.id, async () => {
			const existing = await this.status(request.id, context);
			if (existing) {
				return existing;
			}
			const source = await resolveCheckout(request.original);
			const desired = resolve(request.checkout);
			const checkout = join(await realpath(dirname(desired)), basename(desired));
			const token = randomUUID();
			const base = await resolveWorktreeBase(source.checkout, token, request, context);
			const plan: ReadyPlan = { token, original: source.checkout, project: source.project, checkout, base };
			const model = request.model ?? this.#agent.model;
			if (model) {
				plan.model = model;
			}
			return this.#harness.commit(async (tx) => {
				const intent = await tx.doc(Provisions, request.id, null);
				if (!intent.state) {
					intent.state = { phase: "planned", plan };
				}
				return copyProvision(intent.state);
			}, context);
		});
	}

	/** Read a request's durable phase without running Git. */
	async status(id: string, context: Context) {
		return (await this.#harness.snapshot(Provisions, id, context))?.state;
	}

	/** Persist confirmation only when this invocation proved that Git created the planned checkout. */
	confirm(id: string, context: Context): Promise<ProvisionState> {
		return share(this.#confirming, id, async () => {
			const current = await this.status(id, context);
			if (!current) {
				throw new Error("No provisioning intent");
			}
			if (current.phase === "registered") {
				return current;
			}
			await applyWorktree(current.plan, current.phase, context);
			return this.#harness.commit(async (tx) => {
				const intent = await tx.doc(Provisions, id, null);
				if (intent.state?.phase === "planned") {
					intent.state = { phase: "confirmed", plan: current.plan };
				}
				if (!intent.state) {
					throw new Error("Provisioning intent disappeared");
				}
				return copyProvision(intent.state);
			}, context);
		});
	}

	/** Register the confirmed worktree and project history together, without admitting a prompt. */
	async register(id: string, context: Context): Promise<ConversationId> {
		await this.confirm(id, context);
		return this.#harness.commit(async (tx) => {
			const intent = await tx.doc(Provisions, id, null);
			const current = intent.state;
			if (current?.phase === "registered") {
				return current.session;
			}
			if (current?.phase !== "confirmed") {
				throw new Error("Worktree has not been confirmed");
			}
			const { plan } = current;
			const root = await tx.createConversation({ ownership: { kind: "ownerless" } });
			await configure(tx, root.id, { ...this.#agent, cwd: plan.checkout, model: plan.model });
			await recordProjectSession(tx, root.id, plan);
			await acquireCheckout(tx, root.id);
			(await tx.doc(ProvisionedCheckout, root.id)).plan = {
				token: plan.token,
				original: plan.original,
				project: plan.project,
				checkout: plan.checkout,
				base: { ...plan.base },
			};
			intent.state = { phase: "registered", plan, session: root.id };
			return root.id;
		}, context);
	}
}

function copyProvision(state: ProvisionState): ProvisionState {
	// Transaction drafts are revoked on commit, including nested data.
	const { plan } = state;
	return {
		...state,
		plan: { ...plan, base: { ...plan.base }, ...(plan.model && { model: { ...plan.model } }) },
	};
}

function share<T>(inFlight: Map<string, Promise<T>>, id: string, run: () => Promise<T>): Promise<T> {
	const existing = inFlight.get(id);
	if (existing) {
		return existing;
	}
	const pending = run().finally(() => inFlight.delete(id));
	inFlight.set(id, pending);
	return pending;
}
