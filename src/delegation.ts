// Start a fresh delegate in the spawning branch's session, with an exact provenance entry.
import type { Context } from "@earendil-works/chord/context";
import {
	AgentDoc,
	configure,
	defineDoc,
	defineExtension,
	defineTask,
	defineTool,
} from "@earendil-works/pi-durable";
import type { ConversationId, Harness, ModelRef, TaskId, Tx } from "@earendil-works/pi-durable";
import { obj, opt, str } from "@earendil-works/pi-schema";
import { enqueueDelegateBrief, routeBackgroundReport, withdrawDelegateWork } from "./branch-admission.ts";
import { assertWorkspaceAvailable } from "./checkout-claims.ts";
import { Delegate, DelegateCancelled } from "./delegate-reports.ts";
import type { DelegateCancellation } from "./delegate-reports.ts";
import { Branches, recordSessionDelegate, sessionRoot, sessionWorkspace } from "./session-catalog.ts";
import type { SpawnLink } from "./session-catalog.ts";

type SpawnRequest = { id: string; brief: string; model?: ModelRef };
export type DelegateCancellationStatus = { status: "not-requested" | "draining" | "cancelled" | "failed" };

const Spawns = defineDoc<{ requests: Record<string, SpawnLink> }>({
	kind: "nest.delegate-spawns",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ requests: {} }),
	checkpointWhen: () => false,
});

/** Start and inspect local delegates without reusing the spawning conversation's history. */
export class Delegation {
	readonly #harness: Harness;

	constructor(harness: Harness) {
		this.#harness = harness;
	}

	/** Persist the new conversation, spawn entry, and first brief together; retry by spawner and request ID. */
	async spawn(spawner: ConversationId, request: SpawnRequest, context: Context): Promise<SpawnLink> {
		const result = await this.#harness.commit((tx) => prepareSpawn(tx, spawner, request, "request"), context);
		this.#harness.resume();
		return result;
	}

	/** Mark exactly this delegate and its spawned descendants, then wait for their recoverable abort. */
	async cancel(child: ConversationId, context: Context): Promise<DelegateCancellation | undefined> {
		const cancellation = await this.#beginCancellation(child, context);
		if (cancellation?.status !== "draining") {
			return cancellation;
		}
		const outcome = await this.#harness.waitForTask(cancellation.task, context);
		if (outcome.state.outcome.status !== "completed") {
			throw new Error("Subagent cancellation did not finish");
		}
		return (await this.#harness.snapshot(Delegate, child, context))?.cancellation;
	}

	/** Request cancellation without keeping a client connected while the subtree drains. */
	async requestCancellation(
		child: ConversationId,
		context: Context,
	): Promise<DelegateCancellationStatus | undefined> {
		await this.#beginCancellation(child, context);
		return this.cancellationStatus(child, context);
	}

	/** Read cancellation only for a real delegate, without exposing its internal task ID. */
	cancellationStatus(
		child: ConversationId,
		context: Context,
	): Promise<DelegateCancellationStatus | undefined> {
		return this.#harness.commit(async (tx) => {
			if (!(await tx.conversation(child))) {
				return undefined;
			}
			const { spawn, cancellation } = await tx.doc(Delegate, child);
			if (!spawn) {
				return undefined;
			}
			if (!cancellation) {
				return { status: "not-requested" };
			}
			if (cancellation.status === "cancelled") {
				return { status: "cancelled" };
			}
			const task = await tx.task(cancellation.task);
			return { status: !task || task.state.status === "terminal" ? "failed" : "draining" };
		}, context);
	}

	async #beginCancellation(
		child: ConversationId,
		context: Context,
	): Promise<DelegateCancellation | undefined> {
		const cancellation = await this.#harness.commit(async (tx) => {
			if (!(await tx.conversation(child))) {
				return undefined;
			}
			const state = await tx.doc(Delegate, child);
			const root = await sessionRoot(tx, child);
			if (!state.spawn || root === undefined || state.cancellation) {
				return state.cancellation && { ...state.cancellation };
			}
			const target = { ...state.spawn };
			const { delegates } = await tx.doc(Branches, root);
			const reached = new Set([child]);
			const links = [target];
			const waiting = new Set<TaskId<null>>();
			for (const link of delegates ?? []) {
				if (!reached.has(link.spawner)) {
					continue;
				}
				reached.add(link.id);
				const nested = (await tx.doc(Delegate, link.id)).cancellation;
				if (nested?.status === "draining") {
					waiting.add(nested.task);
				} else if (!nested) {
					links.push({ ...link });
				}
			}
			const task = await tx.createTask(
				cancelDelegate,
				{ links, waiting: [...waiting] },
				{
					conversationId: root,
					ownership: { kind: "conversation" },
					background: true,
				},
			);
			const pending = { status: "draining", task } as const;
			state.reports.cancellation = { status: "waiting" };
			for (const { id } of links) {
				(await tx.doc(Delegate, id)).cancellation = pending;
				await withdrawDelegateWork(tx, id);
			}
			return pending;
		}, context);
		if (cancellation?.status === "draining") {
			this.#harness.resume();
		}
		return cancellation;
	}
}

async function prepareSpawn(
	tx: Tx,
	spawner: ConversationId,
	request: SpawnRequest,
	source: "request" | "tool",
): Promise<SpawnLink> {
	if (!(await tx.conversation(spawner))) {
		throw new Error("Unknown spawning conversation");
	}
	const { requests } = await tx.doc(Spawns, spawner);
	const key = source === "tool" ? `delegate-tool:${request.id}` : `delegate:${request.id}`;
	const existing = requests[key];
	if (existing) {
		return { ...existing };
	}
	if ((await tx.doc(Delegate, spawner)).cancellation) {
		throw new DelegateCancelled();
	}
	const root = await sessionRoot(tx, spawner);
	if (root === undefined) {
		throw new Error("Delegation requires a registered session");
	}
	await assertWorkspaceAvailable(tx, root);
	const workspace = await tx.doc(AgentDoc, root);
	const cwd = (await sessionWorkspace(tx, root))?.checkout ?? workspace.cwd;
	const model = request.model ?? (await tx.doc(AgentDoc, spawner)).model;
	if (!model) {
		throw new Error("Spawning conversation has no configured model");
	}
	const child = await tx.createConversation({ ownership: { kind: "ownerless" } });
	await configure(tx, child.id, { cwd, model: { ...model }, instructions: workspace.instructions });
	const entry = await tx.appendEntry(spawner, {
		kind: "nest.delegate-spawn",
		data: { id: child.id, brief: request.brief, model: { ...model } },
	});
	const link = { id: child.id, spawner, at: entry.id };
	await recordSessionDelegate(tx, root, link);
	(await tx.doc(Delegate, child.id)).spawn = link;
	await enqueueDelegateBrief(
		tx,
		root,
		child.id,
		{
			text: request.brief,
			requestId: `nest.delegate-brief:${child.id}`,
			mode: "followUp",
		},
		source,
	);
	requests[key] = link;
	return link;
}

const delegateTool = defineTool({
	name: "delegate",
	description:
		"Start a subagent on a self-contained brief in this session's checkout. It does not inherit this conversation. Its result arrives as a follow-up.",
	parameters: obj({
		brief: str({ minLength: 1, description: "The complete task brief for the subagent" }),
		model: opt(obj({ provider: str({ minLength: 1 }), modelId: str({ minLength: 1 }) })),
	}),
	// The durable tool task ID and the spawn outcome are committed together with creation.
	replay: "safe",
	execute: async ({ brief, model }, api, context) => {
		const link = await api.commit(
			(tx) =>
				prepareSpawn(
					tx,
					api.conversationId,
					{
						id: String(api.taskId),
						brief,
						model,
					},
					"tool",
				),
			context,
		);
		return {
			output: [{ type: "text", text: `Subagent ${link.id} started. Its result will arrive as a follow-up.` }],
			structuredOutput: { id: link.id },
		};
	},
});

type CancellationInput = { links: Array<SpawnLink>; waiting: Array<TaskId<null>> };

const cancelDelegate = defineTask<CancellationInput, { phase: "abort" }, null>({
	name: "nest.cancel-delegate",
	version: 1,
	initial: () => ({ phase: "abort" }),
	phases: {
		abort: async ({ input }, runtime, context) => {
			const [target, ...descendants] = input.links;
			const parent = await runtime.conversation(target.spawner, context);
			if (!parent) {
				throw new Error("Delegate lost its spawning conversation");
			}
			await Promise.all(
				input.links.map(async ({ id }) => {
					await (await runtime.conversation(id, context))?.abort(context, { background: true });
				}),
			);
			for (const id of input.waiting) {
				const result = await runtime.waitForTask(id, context);
				if (result.state.outcome.status !== "completed") {
					throw new Error("Descendant cancellation did not finish");
				}
			}
			await runtime.commit(async (tx) => {
				const requestId = `nest.delegate:${target.id}:cancelled`;
				const route = await routeBackgroundReport(tx, parent, {
					requestId,
					text: `[Subagent ${target.id}] Subagent cancelled.`,
				});
				const state = await tx.doc(Delegate, target.id);
				state.reports.cancellation =
					route === "passive" ? { status: "passive" } : { status: "routed", requestId };
				state.cancellation = { status: "cancelled" };
				for (const { id, spawner } of descendants) {
					(await tx.doc(Delegate, id)).cancellation = { status: "cancelled" };
					await tx.appendEntry(spawner, {
						kind: "nest.background-outcome",
						data: { child: id, status: "cancelled" },
					});
				}
				return { status: "terminal", outcome: { status: "completed", result: null } };
			}, context);
		},
	},
	abort: async (_task, runtime, context) => {
		await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context);
	},
});

/** Install the delegation tool and recoverable targeted cancellation. */
export const delegationExtension = defineExtension({
	name: "nest.delegation",
	tools: [delegateTool],
	tasks: [cancelDelegate],
});
