// Assemble a Nest installation independently of any client transport.
import { join } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai/models";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import type { AgentChange, Extension } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { BashJobRuntime, createBashExtension } from "./bash-jobs.ts";
import { matchesStartupModel } from "./branch-commands.ts";
import { createBranchGoals } from "./branch-goal.ts";
import { BranchLoops, createLoopExtension } from "./branch-loop.ts";
import { createBranchTitles } from "./branch-titles.ts";
import {
	BranchRuntime,
	branchRuntimeExtension,
	branchSettings,
	claudeHandoffPolicy,
	hasPendingManualCompaction,
} from "./branch-runtime.ts";
import { openCacheWarming } from "./cache-warming.ts";
import type { CacheWarmingSettings } from "./cache-warming.ts";
import { openChatGPTModels } from "./chatgpt-auth.ts";
import { ConversationHistory } from "./conversation-history.ts";
import { ConversationTelemetry } from "./conversation-telemetry.ts";
import { Delegation, delegationExtension } from "./delegation.ts";
import { createNestInspect } from "./nest-inspect.ts";
import { createHistoryTools } from "./history-tools.ts";
import { openMcp } from "./mcp.ts";
import type { McpServers } from "./mcp-config.ts";
import { createMontyExtension } from "./monty.ts";
import { ProjectRuntime } from "./project-runtime.ts";
import { openAccountModels } from "./provider-auth.ts";
import { modelProviderId, ProviderModelUnavailable } from "./provider-model.ts";
import type { SubscriptionProvider } from "./provider-model.ts";
import type { RuntimeTimeline } from "./runtime-timeline.ts";
import { recordSessionStart } from "./session-catalog.ts";
import type { SessionCatalog } from "./session-catalog.ts";
import { SessionSettlement, settlementExtension } from "./session-settlement.ts";
import { createSessionTitles } from "./session-titles.ts";
import { createTurnFilesExtension } from "./turn-files.ts";
import { createWorkspaceGuidance } from "./workspace-guidance.ts";
import type { TrustedWorkspace } from "./workspace-guidance.ts";
import { claimInstallation } from "./writer-lock.ts";

export type NestOptions = {
	directory: string;
	/** Parent directory for new managed worktrees; embedded callers default to the state directory. */
	dataDirectory?: string;
	agent: AgentChange;
	extensions: ReadonlyArray<Extension>;
	bashHandoffMs?: number;
	montyPython?: string;
	/** Automatically name untitled sessions after their third successful interactive turn. */
	automaticTitles?: boolean;
	/** Automatically name each fork from its first successfully answered user message. */
	automaticBranchTitles?: boolean;
	trustedWorkspaces?: ReadonlyArray<TrustedWorkspace>;
	cacheWarming?: CacheWarmingSettings;
	mcpServers?: McpServers;
	/** Opt in to explicit branch handoffs using the local Claude Code executable and this model. */
	claudeCodeModel?: string;
} & ({ models: Models } | { provider: SubscriptionProvider });

/** Open the Nest library without creating a socket or exposing a Durable Harness handle. */
export async function openNest(options: NestOptions) {
	const { directory, writer } = await claimInstallation(options.directory);
	try {
		const backend = await openBackend(directory, options);
		let closing: Promise<void> | undefined;
		return {
			...backend.api,
			close() {
				closing ??= backend.close().finally(() => writer.close());
				return closing;
			},
		};
	} catch (error) {
		writer.close();
		throw error;
	}
}

/** Internal host setup: the caller owns the exclusive writer lease until after close. */
export async function openBackend(directory: string, options: NestOptions, runtime?: RuntimeTimeline) {
	let harness: Harness | undefined;
	let history: ConversationHistory;
	let sessions: SessionCatalog;
	function openedHarness(): Harness {
		if (!harness) {
			throw new Error("Nest extension invoked before the backend opened its Harness");
		}
		return harness;
	}

	const model = options.agent.model;
	const models = await startupModels(directory, options);
	const registry = createRegistry();
	registry.install(branchRuntimeExtension);
	if (options.claudeCodeModel !== undefined) {
		registry.install(claudeHandoffPolicy(options.claudeCodeModel));
	}
	registry.install(createLoopExtension(openedHarness));
	const goals = createBranchGoals(openedHarness, hasPendingManualCompaction);
	registry.install(goals.extension);
	registry.install(settlementExtension);
	registry.install(delegationExtension);
	registry.install(createNestInspect(openedHarness, runtime));
	registry.install(
		createHistoryTools(
			() => history,
			() => sessions,
		),
	);
	registry.install(createTurnFilesExtension(openedHarness));
	const guidance = await createWorkspaceGuidance(options.trustedWorkspaces ?? [], context);
	registry.install(guidance.extension);
	registry.install(
		createBashExtension(openedHarness, options.agent.cwd ?? process.cwd(), options.bashHandoffMs),
	);
	if (options.montyPython !== undefined) {
		registry.install(createMontyExtension(options.montyPython));
	}
	for (const extension of options.extensions) {
		registry.install(extension);
	}
	const warming = openCacheWarming(models, "models" in options ? options.cacheWarming : undefined);
	let mcp: Awaited<ReturnType<typeof openMcp>> | undefined;
	try {
		if (options.mcpServers) {
			mcp = await openMcp(options.mcpServers, directory);
			registry.install(mcp.extension);
		}
		const storage = await openNodeSqliteStorage(join(directory, "nest.sqlite"));
		const automaticTitles = options.automaticTitles ?? !("models" in options);
		const titles = createSessionTitles(openedHarness, storage, automaticTitles);
		registry.install(titles.extension);
		registry.install(
			createBranchTitles(openedHarness, storage, options.automaticBranchTitles ?? !("models" in options)),
		);
		const opened = await Harness.open(
			storage,
			{ models: warming.models, registry, settings: branchSettings },
			context,
		);
		harness = opened;
		history = new ConversationHistory(opened);
		const root = await opened.root(context, { agent: options.agent, init: recordSessionStart });
		if (
			!("models" in options) &&
			model &&
			!(await opened.commit((tx) => matchesStartupModel(tx, root.id, model), context))
		) {
			throw new ProviderModelUnavailable("existing-root");
		}
		const branches = new BranchRuntime(opened, guidance.resolveSkills, models);
		const projects = new ProjectRuntime(opened, options.dataDirectory ?? directory, options.agent);
		sessions = projects.sessions;
		const jobs = new BashJobRuntime(opened);
		await branches.restoreCompactions(context);
		runtime?.attach(opened);
		opened.resume();
		return {
			harness: opened,
			models,
			root,
			stopWarming: warming.close,
			async close() {
				await Promise.all([warming.close(), mcp?.close()]);
				await opened.close(context);
			},
			api: {
				claudeCodeModel: options.claudeCodeModel,
				mcpUnavailable: mcp?.unavailable ?? [],
				root: root.id,
				branches,
				loops: new BranchLoops(opened),
				goals: goals.open(),
				sessions,
				titles: titles.open(),
				projects,
				jobs,
				history,
				telemetry: new ConversationTelemetry(opened),
				settlement: new SessionSettlement(opened),
				delegation: new Delegation(opened),
			},
		};
	} catch (error) {
		await Promise.all([warming.close(), mcp?.close()]);
		await harness?.close(context);
		throw error;
	}
}

async function startupModels(directory: string, options: NestOptions) {
	if ("models" in options) {
		return options.models;
	}
	const model = options.agent.model;
	const providerId = modelProviderId(options.provider);
	if (model && model.provider !== providerId) {
		throw new ProviderModelUnavailable("unlisted");
	}
	if (options.provider === "chatgpt") {
		return await openChatGPTModels(directory, model?.modelId);
	}
	const models = await openAccountModels(directory, options.provider);
	if (model && !(await models.getAvailable(providerId)).some(({ id }) => id === model.modelId)) {
		throw new ProviderModelUnavailable("unlisted");
	}
	return models;
}
