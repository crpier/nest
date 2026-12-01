// Own one Pi Durable writer and expose its root conversation over a private Unix socket.
import { randomUUID } from "node:crypto";
import { readFile, rename, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { Conversation, Id } from "@earendil-works/pi-durable";
import { arr, compile, int, nullable, obj, opt, str } from "@earendil-works/pi-schema";
import { openBackend } from "./backend.ts";
import { MergeBackRequiresParent } from "./branch-admission.ts";
import type { PromptReceipt } from "./branch-admission.ts";
import type { NestOptions } from "./backend.ts";
import {
	CompactionPending,
	ForkBoundaryError,
	ForkModelUnavailable,
	ForkRequestConflict,
	UnknownConversation,
} from "./branch-runtime.ts";
import type { BranchRuntime } from "./branch-runtime.ts";
import { ModelSwitchError } from "./branch-commands.ts";
import { CheckoutClaimConflict, WorktreeUnavailable } from "./checkout-claims.ts";
import { clientEntry, clientProgress, clientSubmission } from "./client-view.ts";
import { UnresolvedCitation } from "./conversation-history.ts";
import { streamProgress } from "./daemon-watch.ts";
import { DelegateCancelled } from "./delegate-reports.ts";
import { GoalError, goalChange } from "./branch-goal.ts";
import { LoopError, loopRevision, loopSpec } from "./branch-loop.ts";
import { InvalidInspectionRequest } from "./nest-inspect.ts";
import { resolveCheckout } from "./project.ts";
import { projectCreationInput, worktreeBaseWrite } from "./project-policy-wire.ts";
import { ProjectProvisionError } from "./project-runtime.ts";
import type { ProjectRuntime } from "./project-runtime.ts";
import { openRuntimeTimeline } from "./runtime-timeline.ts";
import type { RuntimeTimeline } from "./runtime-timeline.ts";
import {
	InvalidBranchTitle,
	InvalidSessionTitle,
	ProjectSessionRequestConflict,
	WorktreeBaseRequiresOptIn,
} from "./session-catalog.ts";
import { sessionIndex } from "./session-index.ts";
import { SettlementPending, SettlementRequiresProject } from "./session-settlement.ts";
import { TitlePending } from "./session-titles.ts";
import { SkillRequestError } from "./workspace-guidance.ts";
import { WorktreeRemovalUnverified } from "./worktree-checkout.ts";
import { claimInstallation, removeStaleSocket } from "./writer-lock.ts";

type DaemonState = Awaited<ReturnType<typeof openBackend>>;
const entryIndex = int({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
const recordId = int({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER - 1 });
const citationInput = obj({
	conversation: recordId,
	entry: recordId,
	message: entryIndex,
	part: entryIndex,
	start: entryIndex,
	end: entryIndex,
	expected: str({ minLength: 1 }),
});
const promptInput = compile(
	obj(
		{
			text: str({ pattern: String.raw`\S` }),
			requestId: str(),
			loadSkills: opt(arr(str())),
			citations: opt(arr(citationInput, { maxItems: 8 })),
		},
		{ open: true },
	),
);
const invalidPrompt =
	"Expected nonempty text and requestId (at most 128 characters), with optional loadSkills and citations";
const titleInput = compile(obj({ title: nullable(str()) }));
const modelField = str({ pattern: String.raw`\S`, maxLength: 256 });
const modelSwitchInput = compile(obj({ provider: modelField, modelId: modelField }));
const claudeHandoffInput = compile(
	obj({
		model: modelField,
		approval: str({ pattern: "^[a-f0-9]{64}$" }),
		text: str({ pattern: String.raw`\S`, maxLength: 6000 }),
	}),
);
const goalInput = compile(goalChange);
const setLoopInput = compile(loopSpec);
const stopLoopInput = compile(loopRevision);

/** Claim the state directory before recovering its socket; disconnects do not cancel admitted work. */
export async function startDaemon(options: NestOptions) {
	const { directory, writer } = await claimInstallation(options.directory);

	const socket = join(directory, "nest.sock");
	let ready: { backend: DaemonState; identity: string } | undefined;
	const requests = new Set<Promise<void>>();
	const server = createServer((request, response) => {
		if (!ready) {
			json(response, 503, { error: "Nest is not ready" });
			return;
		}
		const handling = handle(request, response, ready.backend, ready.identity).catch((error: unknown) => {
			if (response.destroyed || response.writableEnded) {
				return;
			}
			if (response.headersSent) {
				response.destroy();
				return;
			}
			// Internal errors are distinguished by identity, not by properties on thrown values.
			// oxlint-disable @nkzw/no-instanceof
			if (error instanceof RequestError) {
				json(response, error.status, { error: error.message });
			} else if (error instanceof UnknownConversation) {
				json(response, 404, { error: error.message });
			} else if (error instanceof LoopError) {
				json(response, error.code === "invalid_loop" ? 400 : 409, { code: error.code, error: error.message });
			} else if (error instanceof ModelSwitchError) {
				json(response, error.code === "model_unavailable" ? 422 : 409, {
					code: error.code,
					error: error.message,
				});
			} else if (error instanceof GoalError) {
				json(response, error.code === "invalid_goal" ? 400 : 409, { code: error.code, error: error.message });
			} else if (error instanceof DelegateCancelled) {
				json(response, 409, { code: "delegate_cancelled", error: error.message });
			} else if (error instanceof CheckoutClaimConflict) {
				json(response, 409, { error: error.message, holder: error.holder });
			} else if (error instanceof CompactionPending) {
				json(response, 409, { code: "compaction_pending", requestId: error.requestId });
			} else if (error instanceof SettlementPending) {
				json(response, 409, { code: "settlement_pending", requestId: error.requestId });
			} else if (error instanceof SettlementRequiresProject) {
				json(response, 422, { code: "not_project_session", error: error.message });
			} else if (error instanceof WorktreeRemovalUnverified) {
				json(response, 409, { status: "unverified", error: error.message });
			} else if (error instanceof WorktreeUnavailable || error instanceof ProjectSessionRequestConflict) {
				json(response, 409, { error: error.message });
			} else if (error instanceof ForkRequestConflict) {
				json(response, 409, { code: "fork_selection_conflict", error: error.message });
			} else if (error instanceof ForkModelUnavailable) {
				json(response, 422, { code: "fork_model_unavailable", error: error.message });
			} else if (error instanceof ForkBoundaryError) {
				json(response, 422, { code: "fork_boundary", reason: error.reason });
			} else if (error instanceof MergeBackRequiresParent) {
				json(response, 422, { code: "merge_back_requires_parent", error: error.message });
			} else if (error instanceof InvalidInspectionRequest) {
				json(response, 422, { code: "invalid_inspection_request", error: error.message });
			} else if (error instanceof UnresolvedCitation) {
				json(response, 422, { code: "unresolved_citation", error: error.message });
			} else if (error instanceof TitlePending) {
				json(response, 409, { code: "title_pending", requestId: error.requestId });
			} else if (error instanceof InvalidBranchTitle) {
				json(response, 422, { code: "invalid_branch_title", error: error.message });
			} else if (error instanceof InvalidSessionTitle) {
				json(response, 422, { code: "invalid_session_title", error: error.message });
			} else if (error instanceof SkillRequestError) {
				json(response, 422, { code: "invalid_skill_selection", error: error.message });
			} else if (error instanceof WorktreeBaseRequiresOptIn) {
				json(response, 422, { code: "base_requires_worktree_mode", error: error.message });
			} else if (error instanceof ProjectProvisionError) {
				json(response, 422, { error: error.message });
				// oxlint-enable @nkzw/no-instanceof
			} else {
				// Unknown exceptions can contain provider payloads or Git command output.
				process.stderr.write("Nest request failed unexpectedly\n");
				json(response, 500, { error: "Nest request failed" });
			}
		});
		requests.add(handling);
		void handling.finally(() => requests.delete(handling));
	});

	let backend: DaemonState | undefined;
	let timeline: RuntimeTimeline | undefined;
	let closing: Promise<void> | undefined;
	function close(): Promise<void> {
		closing ??= (async () => {
			ready = undefined;
			void backend?.stopWarming();
			let stopped = false;
			try {
				if (server.listening) {
					const closed = new Promise<void>((done) => {
						server.close(() => done());
					});
					// Cut off incomplete request bodies; admitted work does not depend on the socket.
					server.closeAllConnections();
					await closed;
				}
				// Closing connections does not join async handlers. Keep the lease and backend
				// alive for handlers that already started a durable operation.
				await Promise.allSettled(requests);
				await backend?.close();
				stopped = backend !== undefined;
			} finally {
				try {
					timeline?.close(stopped ? "stopped" : "failed");
				} finally {
					writer.close();
				}
			}
		})();
		return closing;
	}

	try {
		const identity = await installationIdentity(directory);
		await removeStaleSocket(socket);
		await new Promise<void>((done, fail) => {
			server.once("error", fail);
			server.listen(socket, () => {
				server.off("error", fail);
				done();
			});
		});
		timeline = openRuntimeTimeline(directory);
		backend = await openBackend(directory, options, timeline);
		ready = { backend, identity };
		return { ...backend.api, socket, close };
	} catch (error) {
		await close();
		throw error;
	}
}

async function installationIdentity(directory: string) {
	const path = join(directory, "installation-id");
	try {
		const identity = await readFile(path, "utf8");
		if (!/^[\da-f-]{36}$/.test(identity)) {
			throw new Error("Invalid Nest installation ID");
		}
		return identity;
	} catch (error) {
		if (!error || typeof error !== "object" || !("code" in error) || error.code !== "ENOENT") {
			throw error;
		}
	}
	const identity = randomUUID();
	const temp = `${path}.${identity}`;
	await writeFile(temp, identity, { mode: 0o600, flag: "wx" });
	await rename(temp, path);
	return identity;
}

async function handle(
	request: IncomingMessage,
	response: ServerResponse,
	{
		harness,
		models,
		root,
		api: {
			branches,
			projects,
			jobs,
			settlement,
			history,
			telemetry,
			delegation,
			loops,
			goals,
			titles,
			claudeCodeModel,
		},
	}: DaemonState,
	identity: string,
) {
	const url = new URL(request.url ?? "/", "http://localhost");
	if (url.pathname.startsWith("/installations/")) {
		const prefix = `/installations/${identity}/`;
		if (!url.pathname.startsWith(prefix)) {
			throw new RequestError(409, "The attached installation changed. Reconnect before sending.");
		}
		url.pathname = url.pathname.slice(prefix.length - 1);
	}
	if (request.method === "GET" && url.pathname === "/identity") {
		json(response, 200, { identity });
		return;
	}
	if (request.method === "GET" && url.pathname === "/sessions") {
		json(response, 200, await sessionIndex(harness, projects.sessions, context));
		return;
	}
	if (request.method === "GET" && url.pathname === "/models") {
		json(response, 200, {
			models: models
				.getModels()
				.map(({ provider, id, name, contextWindow }) => ({ provider, modelId: id, name, contextWindow })),
		});
		return;
	}
	if (url.pathname.startsWith("/project/") && (await handleProject(request, response, url, projects))) {
		return;
	}
	const jobAction =
		request.method === "POST" &&
		/^(?:\/chats\/(\d+))?\/jobs\/(\d+)\/(acknowledge|cancel)$/.exec(url.pathname);
	if (jobAction) {
		const target = jobAction[1] === undefined ? root.id : position<"conversation">(jobAction[1]);
		const id = position<"task">(jobAction[2]);
		const job =
			jobAction[3] === "cancel"
				? await jobs.cancel(target, id, context)
				: await jobs.acknowledgeInterrupted(target, String(id), context);
		if (!job) {
			throw new RequestError(
				404,
				jobAction[3] === "cancel"
					? "Unknown Bash job on this conversation"
					: "No interrupted Bash job with that ID on this conversation",
			);
		}
		json(response, 200, job);
		return;
	}
	const action =
		/^(?:\/chats\/(\d+))?\/(input|steer|stop|view|history|jobs|watch|tree|fork|cancel-fork|prompt|withdraw-prompt|checkout|settlement|turn-files|remove-worktree|usage|measurements|title|branch-title|auto-name|merge-back|cancel-merge-back|compaction|cancel-compaction|model|delegate-cancellation|loop|stop-loop|goal|switch-model|compact-here|claude-code)$/.exec(
			url.pathname,
		);
	if (action) {
		const target = action[1] === undefined ? root.id : position<"conversation">(action[1]);
		const command = action[2];
		if (command === "claude-code" && (request.method === "GET" || request.method === "POST")) {
			const id = queryRequestId(url);
			if (request.method === "GET" && id !== undefined) {
				const receipt = await branches.commandStatus(target, command, id, context);
				if (!receipt) {
					throw new RequestError(404, "Unknown Claude Code request");
				}
				json(response, 200, receipt);
				return;
			}
			if (request.method === "POST" && url.searchParams.get("stop") === "1") {
				if (id === undefined) {
					throw new RequestError(400, "A request ID is required");
				}
				const receipt = await branches.stopClaude(target, id, context);
				if (!receipt) {
					throw new RequestError(404, "Unknown Claude Code request");
				}
				json(response, receipt.status === "running" ? 202 : 200, receipt);
				return;
			}
			if (request.method === "POST" && url.searchParams.get("acknowledge") === "1") {
				if (id === undefined) {
					throw new RequestError(400, "A request ID is required");
				}
				const receipt = await branches.acknowledgeClaude(target, id, context);
				if (!receipt) {
					throw new RequestError(404, "No lost Claude Code launcher for this request");
				}
				json(response, 200, receipt);
				return;
			}
			if (claudeCodeModel === undefined) {
				throw new RequestError(404, "Claude Code handoffs are not enabled");
			}
			if (!(await branches.canHandoffClaude(target, context))) {
				throw new RequestError(404, "Claude Code handoffs require a registered project checkout");
			}
			if (request.method === "GET") {
				if (url.searchParams.get("capability") === "1") {
					json(response, 200, { model: claudeCodeModel });
					return;
				}
				const preview = await branches.previewClaude(target, claudeCodeModel, context);
				if (!preview) {
					throw new RequestError(404, "No verified checkout for this branch");
				}
				json(response, 200, preview);
				return;
			}
			if (id === undefined || id.startsWith("nest.")) {
				throw new RequestError(400, "A non-reserved request ID is required");
			}
			const input = await readJsonRequest(
				request,
				claudeHandoffInput.check,
				"Expected a reviewed handoff and a request of at most 6000 characters",
			);
			if (input.model !== claudeCodeModel) {
				throw new RequestError(409, "Claude Code model changed; review the handoff again");
			}
			const receipt = await branches.queueCommand(target, { kind: command, id, ...input }, context);
			if (!receipt) {
				throw new UnknownConversation();
			}
			json(response, receipt.status === "queued" || receipt.status === "running" ? 202 : 200, receipt);
			return;
		}
		if (
			(command === "switch-model" || command === "compact-here") &&
			(request.method === "GET" || request.method === "POST")
		) {
			const id = queryRequestId(url);
			if (id === undefined) {
				throw new RequestError(400, "A request ID is required");
			}
			const status =
				request.method === "GET"
					? await branches.commandStatus(target, command, id, context)
					: await branches.queueCommand(
							target,
							command === "compact-here"
								? { kind: command, id }
								: {
										kind: command,
										id,
										model: await readJsonRequest(
											request,
											modelSwitchInput.check,
											"Expected an exact provider and modelId",
										),
									},
							context,
						);
			if (!status) {
				throw new RequestError(404, "Unknown branch command or conversation");
			}
			json(
				response,
				request.method === "POST" && (status.status === "queued" || status.status === "running") ? 202 : 200,
				status,
			);
			return;
		}
		if (action[2] === "goal" && (request.method === "GET" || request.method === "POST")) {
			const status =
				request.method === "GET"
					? await goals.status(target, context)
					: await goals.change(
							target,
							await readJsonRequest(request, goalInput.check, "Expected goal action and revision"),
							context,
						);
			if (!status) {
				throw new UnknownConversation();
			}
			json(response, 200, status);
			return;
		}
		if (request.method === "GET" && action[2] === "loop") {
			const status = await loops.status(target, context);
			if (!status) {
				throw new UnknownConversation();
			}
			json(response, 200, status);
			return;
		}
		if (request.method === "POST" && (action[2] === "loop" || action[2] === "stop-loop")) {
			const change =
				action[2] === "loop"
					? {
							action: "set" as const,
							...(await readJsonRequest(
								request,
								setLoopInput.check,
								"Expected revision, instruction, and intervalMs from 10000 to 86400000",
							)),
						}
					: {
							action: "stop" as const,
							...(await readJsonRequest(request, stopLoopInput.check, "Expected revision")),
						};
			const status = await loops.change(target, change, context);
			if (!status) {
				throw new UnknownConversation();
			}
			json(response, 200, status);
			return;
		}
		if (request.method === "POST" && (action[2] === "input" || action[2] === "steer")) {
			const { text, requestId, loadSkills, citations } = await readJsonRequest(
				request,
				promptInput.check,
				invalidPrompt,
			);
			if (!validRequestId(requestId)) {
				throw new RequestError(400, invalidPrompt);
			}
			if (requestId.startsWith("nest.")) {
				throw new RequestError(400, "Prompt request IDs starting with nest. are reserved");
			}
			const receipt = await branches.admitPrompt(
				target,
				{
					text,
					requestId,
					loadSkills,
					mode: action[2] === "steer" ? "steer" : "followUp",
					citations: citations?.map(({ conversation, entry, ...selection }) => ({
						...selection,
						conversation: position<"conversation">(String(conversation)),
						entry: position<"entry">(String(entry)),
					})),
				},
				context,
			);
			json(response, 202, { id: wireReceipt(receipt) });
			return;
		}
		if (request.method === "POST" && action[2] === "stop") {
			await branches.stop(target, context);
			json(response, 200, { status: "stopped" });
			return;
		}
		if (command === "auto-name" && (request.method === "GET" || request.method === "POST")) {
			const id = queryRequestId(url);
			if (request.method === "POST" && (id === undefined || id.startsWith("nest."))) {
				throw new RequestError(400, "A non-reserved request ID is required");
			}
			const result =
				request.method === "POST" && id !== undefined
					? await titles.request(target, id, context)
					: await titles.status(target, id, context);
			if (!result) {
				throw new RequestError(404, "Unknown title request or session");
			}
			json(
				response,
				request.method === "POST" && (result.status === "queued" || result.status === "running") ? 202 : 200,
				result,
			);
			return;
		}
		if (request.method === "POST" && action[2] === "title") {
			const { title } = await readJsonRequest(request, titleInput.check, "Expected a title string or null");
			const result = await projects.sessions.setTitle(target, title, context);
			if (result === undefined) {
				throw new RequestError(404, "Unknown session");
			}
			json(response, 200, result);
			return;
		}
		if (request.method === "POST" && command === "branch-title") {
			const { title } = await readJsonRequest(request, titleInput.check, "Expected a title string or null");
			const result = await projects.sessions.setBranchTitle(target, title, context);
			if (result === undefined) {
				throw new RequestError(404, "Unknown fork");
			}
			json(response, 200, result);
			return;
		}
		if (request.method === "GET" && action[2] === "tree") {
			const tree = await projects.sessions.sessionTree(target, context);
			if (!tree) {
				throw new RequestError(404, "Unknown session");
			}
			json(response, 200, tree);
			return;
		}
		if (
			(action[2] === "fork" && (request.method === "POST" || request.method === "GET")) ||
			(action[2] === "cancel-fork" && request.method === "POST")
		) {
			const operation = request.method === "GET" ? "status" : action[2] === "fork" ? "create" : "cancel";
			await handleFork(response, url, operation, branches, target);
			return;
		}
		const conversation = target === root.id ? root : await harness.conversation(target, context);
		if (!conversation) {
			throw new RequestError(404, "Unknown conversation");
		}
		if (request.method === "GET" && action[2] === "model") {
			json(response, 200, { model: (await conversation.agent(context)).model ?? null });
			return;
		}
		if (request.method === "POST" && action[2] === "withdraw-prompt") {
			await handlePromptLookup(response, url, branches, conversation.id, "withdraw");
			return;
		}
		if (action[2] === "delegate-cancellation" && (request.method === "GET" || request.method === "POST")) {
			const result =
				request.method === "POST"
					? await delegation.requestCancellation(conversation.id, context)
					: await delegation.cancellationStatus(conversation.id, context);
			if (!result) {
				throw new RequestError(404, "Selected conversation is not a delegate");
			}
			json(response, request.method === "POST" && result.status === "draining" ? 202 : 200, result);
			return;
		}
		if (request.method === "GET" && action[2] === "jobs") {
			json(response, 200, { jobs: await jobs.list(conversation.id, context) });
			return;
		}
		if (request.method === "GET" && action[2] === "prompt") {
			await handlePromptLookup(response, url, branches, conversation.id, "read");
			return;
		}
		if (
			(action[2] === "compaction" && (request.method === "GET" || request.method === "POST")) ||
			(action[2] === "cancel-compaction" && request.method === "POST")
		) {
			const id = queryRequestId(url);
			if (id === undefined) {
				throw new RequestError(400, "A request ID is required");
			}
			const result =
				request.method === "GET"
					? await branches.compactionStatus(conversation.id, id, context)
					: action[2] === "compaction"
						? await branches.requestCompaction(conversation.id, id, context)
						: await branches.cancelCompaction(conversation.id, id, context);
			if (!result) {
				throw new RequestError(404, "Unknown compaction request");
			}
			if (action[2] === "cancel-compaction" && result.status === "running") {
				json(response, 409, { code: "compaction_already_started", status: "running" });
			} else {
				json(
					response,
					request.method === "POST" && (result.status === "queued" || result.status === "running")
						? 202
						: 200,
					result,
				);
			}
			return;
		}
		if (
			(action[2] === "merge-back" && (request.method === "GET" || request.method === "POST")) ||
			(action[2] === "cancel-merge-back" && request.method === "POST")
		) {
			const id = queryRequestId(url);
			if (id === undefined) {
				throw new RequestError(400, "A request ID is required");
			}
			const result =
				request.method === "GET"
					? await branches.mergeBackStatus(conversation.id, id, context)
					: action[2] === "merge-back"
						? await branches.requestMergeBack(conversation.id, id, context)
						: await branches.cancelMergeBack(conversation.id, id, context);
			if (!result) {
				throw new RequestError(404, "Unknown merge-back request");
			}
			json(response, request.method === "POST" && result.status === "queued" ? 202 : 200, result);
			return;
		}
		if (request.method === "GET" && action[2] === "usage") {
			const summary = await telemetry.summary(conversation.id, context);
			if (!summary) {
				throw new RequestError(404, "Unknown conversation");
			}
			json(response, 200, summary);
			return;
		}
		if (request.method === "GET" && action[2] === "measurements") {
			const page = await telemetry.read(conversation.id, historyBounds(url), 50, undefined, context);
			if (!page) {
				throw new RequestError(404, "Unknown conversation");
			}
			json(response, 200, { items: page.items, before: page.before });
			return;
		}
		if (request.method === "GET" && action[2] === "turn-files") {
			const [last, ...extra] = url.searchParams.getAll("last");
			if (last === undefined || extra.length) {
				throw new RequestError(400, "One last entry ID is required");
			}
			const observation = await history.turnFilesAt(conversation.id, position<"entry">(last), context);
			if (!observation) {
				throw new RequestError(404, "No file observation for that visible turn");
			}
			json(response, 200, observation);
			return;
		}
		if (request.method === "GET" && action[2] === "checkout") {
			json(response, 200, await settlement.inspect(conversation.id, context));
			return;
		}
		if (request.method === "POST" && action[2] === "remove-worktree") {
			const result = await projects.removeWorktree(conversation.id, context);
			json(
				response,
				result.status === "removed" ? 200 : result.status === "not-provisioned" ? 422 : 409,
				result,
			);
			return;
		}
		if (action[2] === "settlement" && (request.method === "GET" || request.method === "POST")) {
			const id = queryRequestId(url);
			if (id === undefined) {
				throw new RequestError(400, "A request ID is required");
			}
			const result =
				request.method === "POST"
					? await settlement.request(conversation.id, id, context)
					: await settlement.status(conversation.id, id, context);
			if (!result) {
				throw new RequestError(404, "Unknown settlement request");
			}
			json(response, request.method === "POST" && result.status === "waiting" ? 202 : 200, result);
			return;
		}
		if (await handleConversation(request, response, url, action[2], conversation, branches)) {
			return;
		}
	}
	const held =
		request.method === "GET" ? /^\/submissions\/held-(\d+)-([A-Za-z0-9_-]+)$/.exec(url.pathname) : null;
	if (held) {
		const target = position<"conversation">(held[1]);
		// The opaque wire receipt contains a JSON string so even escaped Unicode is lossless.
		let requestId: unknown;
		try {
			requestId = JSON.parse(Buffer.from(held[2], "base64url").toString("utf8"));
		} catch {
			throw new RequestError(400, "Invalid held prompt receipt");
		}
		if (typeof requestId !== "string") {
			throw new RequestError(400, "Invalid held prompt receipt");
		}
		const status = await branches.heldPromptStatus(target, requestId, context);
		if (status?.status === "admitted") {
			const submission = await harness.submission(status.id, context);
			if (!submission) {
				throw new Error("Missing accepted Durable submission");
			}
			json(response, 200, clientSubmission(await submission.status(context)));
			return;
		}
		if (status) {
			json(response, 200, status);
			return;
		}
	}
	const match = request.method === "GET" ? /^\/submissions\/(\d+)$/.exec(url.pathname) : null;
	if (match) {
		const submission = await harness.submission(position<"submission">(match[1]), context);
		if (submission) {
			json(response, 200, clientSubmission(await submission.status(context)));
			return;
		}
	}
	throw new RequestError(404, "Not found");
}

function wireReceipt(receipt: PromptReceipt): number | string {
	return receipt.kind === "durable"
		? receipt.id
		: `held-${receipt.target}-${Buffer.from(JSON.stringify(receipt.requestId)).toString("base64url")}`;
}

async function handlePromptLookup(
	response: ServerResponse,
	url: URL,
	branches: BranchRuntime,
	target: Id<"conversation">,
	operation: "read" | "withdraw",
) {
	const requestId = queryRequestId(url);
	if (requestId === undefined) {
		throw new RequestError(400, "A request ID is required");
	}
	const found =
		operation === "withdraw"
			? await branches.withdrawPrompt(target, requestId, context)
			: await branches.lookupPrompt(target, requestId, context);
	if (!found) {
		throw new RequestError(404, "No accepted prompt with that request ID on this conversation");
	}
	const id = wireReceipt(found.receipt);
	if (found.kind === "held") {
		const { held } = found;
		json(
			response,
			200,
			held.status === "queued"
				? { id, state: "queued" }
				: {
						id,
						state:
							held.reason === "model-switch-failed"
								? "not-run"
								: held.reason === "requested" || held.reason === "stopped"
									? "stopped"
									: "failed",
						reason: held.reason,
						holder: held.reason === "checkout-claimed" ? held.holder : undefined,
						switchRequestId: held.reason === "model-switch-failed" ? held.switchRequestId : undefined,
						text: held.reason === "model-switch-failed" ? held.text : undefined,
					},
		);
		return;
	}
	const { status, reason, entry, answer, id: submissionId } = clientSubmission(found.submission);
	const state =
		status === "queued"
			? "queued"
			: status === "placed"
				? "running"
				: status === "done"
					? "answered"
					: reason === "aborted"
						? "stopped"
						: "failed";
	const receipt = { id, state, submissionId, entry, answer, turn: found.turn, reason };
	if (operation === "withdraw" && state === "running") {
		json(response, 409, { ...receipt, code: "prompt_already_placed" });
	} else {
		json(response, 200, receipt);
	}
}

async function handleProject(
	request: IncomingMessage,
	response: ServerResponse,
	url: URL,
	projects: ProjectRuntime,
): Promise<boolean> {
	const endpoint = `${request.method} ${url.pathname}`;
	if (
		endpoint !== "GET /project/chats" &&
		endpoint !== "POST /project/chats" &&
		endpoint !== "GET /project/policy" &&
		endpoint !== "POST /project/enable-worktrees" &&
		endpoint !== "POST /project/worktree-base"
	) {
		return false;
	}
	const directory = url.searchParams.get("checkout");
	if (!directory || !directory.startsWith("/")) {
		throw new RequestError(400, "An absolute checkout path is required");
	}
	const location = await resolveCheckout(directory).catch(() => {
		throw new RequestError(400, "Not an existing Git checkout");
	});
	switch (endpoint) {
		case "GET /project/chats":
			json(response, 200, { chats: await projects.sessions.projectSessions(location.project, context) });
			break;
		case "POST /project/chats": {
			const requestId = queryRequestId(url) ?? randomUUID();
			const { base } = await readJsonRequest(
				request,
				projectCreationInput.check,
				"Expected an optional local or remote branch as base",
				{},
			);
			json(response, 201, await projects.createSession(location, { requestId, base }, context));
			break;
		}
		case "GET /project/policy":
			json(response, 200, await projects.checkoutPolicy(location, context));
			break;
		case "POST /project/worktree-base": {
			const { base } = await readJsonRequest(
				request,
				worktreeBaseWrite.check,
				"Expected a local or remote branch, or null for automatic selection",
			);
			await projects.setDefaultBase(location, base, context);
			json(response, 200, { status: "saved" });
			break;
		}
		case "POST /project/enable-worktrees": {
			const outcome = await projects.enableClaims(location, context);
			if (outcome.status === "busy") {
				json(response, 409, { code: "project_busy", session: outcome.session });
			} else {
				json(response, 200, { mode: "worktree" });
			}
			break;
		}
	}
	return true;
}

async function handleFork(
	response: ServerResponse,
	url: URL,
	operation: "create" | "status" | "cancel",
	branches: BranchRuntime,
	target: Id<"conversation">,
): Promise<void> {
	const id = queryRequestId(url);
	if (id === undefined) {
		throw new RequestError(400, "A request ID is required");
	}
	if (operation === "create") {
		const [point, ...extra] = url.searchParams.getAll("point");
		if (point === undefined || extra.length) {
			throw new RequestError(400, "One fork point is required");
		}
		const [provider, ...providers] = url.searchParams.getAll("provider");
		const [modelId, ...modelIds] = url.searchParams.getAll("modelId");
		if (
			(provider !== undefined || modelId !== undefined) &&
			(!provider?.trim() || !modelId?.trim() || providers.length || modelIds.length)
		) {
			throw new RequestError(400, "A fork model requires one provider and one modelId");
		}
		const request =
			provider === undefined || modelId === undefined ? { id } : { id, model: { provider, modelId } };
		const outcome =
			point === "tip"
				? await branches.forkTip(target, request, context)
				: point === "start"
					? await branches.forkStart(target, request, context)
					: await branches.forkHistorical(target, { ...request, at: position<"entry">(point) }, context);
		json(response, outcome.status === "queued" ? 202 : 200, outcome);
		return;
	}
	const result =
		operation === "status"
			? await branches.forkStatus(target, id, context)
			: await branches.cancelFork(target, id, context);
	if (!result) {
		throw new RequestError(404, "Unknown fork request");
	}
	json(response, 200, result);
}

function queryRequestId(url: URL): string | undefined {
	const [id, ...extra] = url.searchParams.getAll("requestId");
	if (extra.length || (id !== undefined && !validRequestId(id))) {
		throw new RequestError(400, "Expected one nonempty request ID (at most 128 characters)");
	}
	return id;
}

function validRequestId(id: string): boolean {
	return id.length <= 128 && Boolean(id.trim());
}

async function handleConversation(
	request: IncomingMessage,
	response: ServerResponse,
	url: URL,
	action: string,
	conversation: Conversation,
	branches: BranchRuntime,
): Promise<boolean> {
	if (request.method === "GET" && action === "watch") {
		await streamProgress(conversation, response);
	} else if (request.method === "GET" && action === "view") {
		const after = url.searchParams.get("after");
		const watch = await conversation.watch(
			context,
			after === null ? undefined : { from: position<"entry">(after, 0, 1) },
		);
		try {
			const view = watch.value;
			json(response, 200, {
				conversation: { id: view.conversation.id, parent: view.conversation.parent },
				entries: view.entries.map(clientEntry),
				before: view.before === undefined ? null : (view.entries[0]?.id ?? null),
				progress: clientProgress(view),
				turns: await branches.completedTurns(view.entries, context),
			});
		} finally {
			await watch.stop();
		}
	} else if (request.method === "GET" && action === "history") {
		const page = await conversation.entries(historyBounds(url), 50, undefined, context);
		json(response, 200, {
			entries: page.items.map(clientEntry),
			before: page.next === undefined ? null : page.items.at(-1)?.id,
			turns: await branches.completedTurns(page.items, context),
		});
	} else {
		return false;
	}
	return true;
}

function historyBounds(url: URL) {
	const [before, ...extra] = url.searchParams.getAll("before");
	if (extra.length) {
		throw new RequestError(400, "Expected at most one before cursor");
	}
	// Durable's bound includes the ID; the wire cursor excludes it.
	return before === undefined ? {} : { maxEntryId: position<"entry">(before, 1, -1) };
}

// The route selects the Durable table; the wire value supplies only the position.
function position<Kind extends string>(value: string, min = 1, offset = 0): Id<Kind> {
	const id = Number(value);
	if (!/^\d+$/.test(value) || !Number.isSafeInteger(id) || id < min || id === Number.MAX_SAFE_INTEGER) {
		throw new RequestError(400, "Invalid position");
	}
	// The decimal input is validated above; Durable handles record existence separately.
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion
	return (id + offset) as Id<Kind>;
}

class RequestError extends Error {
	readonly status: number;

	constructor(status: number, message: string) {
		super(message);
		this.status = status;
	}
}

// Decode untrusted wire input even though the socket is private.
async function readJsonRequest<T>(
	request: IncomingMessage,
	check: (value: unknown) => value is T,
	badShape: string,
	empty?: T,
): Promise<T> {
	const chunks: Array<Buffer> = [];
	let size = 0;
	for await (const part of request.iterator({ destroyOnReturn: false })) {
		const chunk: unknown = part;
		if (!Buffer.isBuffer(chunk)) {
			throw new Error("Expected bytes from the HTTP request stream");
		}
		size += chunk.length;
		if (size > 64 * 1024) {
			request.resume();
			throw new RequestError(413, "Input exceeds 64 KiB");
		}
		chunks.push(chunk);
	}
	if (size === 0 && empty !== undefined) {
		return empty;
	}
	let value: unknown;
	try {
		value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
	} catch {
		throw new RequestError(400, "Invalid JSON");
	}
	if (!check(value)) {
		throw new RequestError(400, badShape);
	}
	return value;
}

function json(response: ServerResponse, status: number, body: unknown): void {
	if (response.destroyed || response.writableEnded) {
		return;
	}
	response.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
	response.end(JSON.stringify(body));
}
