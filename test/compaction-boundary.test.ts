// Check what the pinned Durable compaction entry points guarantee to a caller with its own admission queue.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import {
	CompactionEntry,
	CompactionTask,
	createRegistry,
	defineExtension,
	defineTool,
	Harness,
	LiveDoc,
	MemoryStorage,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { obj } from "@earendil-works/pi-schema";
import { BranchRuntime, branchRuntimeExtension, branchSettings } from "../src/branch-runtime.ts";

void test("native compaction can start while a turn is still running", { timeout: 5000 }, async (t) => {
	const models = createModels();
	const provider = fauxProvider();
	models.setProvider(provider.provider);
	const harness = await Harness.open(
		new MemoryStorage(),
		{
			models,
			registry: createRegistry(),
			settings: { compaction: { enabled: false, keepRecentTokens: 20 } },
		},
		context,
	);
	const turnStarted = Promise.withResolvers<void>();
	const releaseTurn = Promise.withResolvers<void>();
	const summaryStarted = Promise.withResolvers<void>();
	const releaseSummary = Promise.withResolvers<void>();
	t.after(async () => {
		releaseTurn.resolve();
		releaseSummary.resolve();
		await harness.close(context);
	});
	const root = await harness.root(context, { agent: { model: { provider: "faux", modelId: "faux-1" } } });
	provider.setResponses([
		fauxAssistantMessage("old answer ".repeat(64)),
		async () => {
			turnStarted.resolve();
			await releaseTurn.promise;
			return fauxAssistantMessage("the busy turn finished");
		},
		async ({ messages }) => {
			assert.match(JSON.stringify(messages), /context summarization assistant/);
			assert.doesNotMatch(JSON.stringify(messages), /the busy turn finished/);
			summaryStarted.resolve();
			await releaseSummary.promise;
			return fauxAssistantMessage("fixture summary");
		},
	]);
	const seed = await root.submit({ type: "input", content: "old question ".repeat(64) }, context);
	assert.equal((await seed.wait(context)).status, "done");
	const busy = await root.submit({ type: "input", content: "new question ".repeat(64) }, context);
	await turnStarted.promise;
	const task = await root.compact(undefined, context);
	await summaryStarted.promise;
	assert.equal((await busy.status(context)).status, "placed");
	const live = await harness.snapshot(LiveDoc, root.id, context);
	assert.ok(live?.compactions?.some(({ taskId }) => taskId === task));
	releaseTurn.resolve();
	releaseSummary.resolve();
	assert.equal((await busy.wait(context)).status, "done");
	assert.equal((await harness.waitForTask(task, context)).state.outcome.status, "completed");
});

void test("creating the exported task directly does not register native live compaction status", async (t) => {
	const harness = await Harness.open(
		new MemoryStorage(),
		{ models: createModels(), registry: createRegistry() },
		context,
	);
	t.after(() => harness.close(context));
	const root = await harness.root(context);
	const task = await harness.commit(
		(tx) =>
			tx.createTask(
				CompactionTask,
				{ reason: "manual" },
				{
					ownership: { kind: "conversation" },
					conversationId: root.id,
					background: false,
				},
			),
		context,
	);
	assert.ok(task);
	assert.equal((await harness.snapshot(LiveDoc, root.id, context))?.compactions, undefined);
});

void test(
	"Nest compacts only after a later steer and follow-up have finished",
	{ timeout: 5000 },
	async (t) => {
		const models = createModels();
		const provider = fauxProvider();
		models.setProvider(provider.provider);
		const registry = createRegistry();
		registry.install(branchRuntimeExtension);
		const tool = defineTool({
			name: "probe_round",
			description: "Open a steering boundary",
			parameters: obj({}),
			execute: async () => ({ output: [{ type: "text", text: "round finished" }] }),
		});
		registry.install(defineExtension({ name: "nest.compaction-probe", tools: [tool] }));
		const harness = await Harness.open(
			new MemoryStorage(),
			{
				models,
				registry,
				settings: { ...branchSettings, compaction: { enabled: false, keepRecentTokens: 20 } },
			},
			context,
		);
		const started = Promise.withResolvers<void>();
		const finishFirst = Promise.withResolvers<void>();
		const laterStarted = Promise.withResolvers<void>();
		const finishLater = Promise.withResolvers<void>();
		t.after(async () => {
			finishFirst.resolve();
			finishLater.resolve();
			await harness.close(context);
		});
		const root = await harness.root(context, { agent: { model: { provider: "faux", modelId: "faux-1" } } });
		const branches = new BranchRuntime(harness);
		assert.deepEqual(await (await branches.queueCompaction(root.id, context)).completion, {
			status: "no-completed-turn",
		});
		const calls: Array<string> = [];
		provider.setResponses([
			async () => {
				calls.push("first");
				started.resolve();
				await finishFirst.promise;
				return fauxAssistantMessage([fauxToolCall(tool.name, {})], { stopReason: "toolUse" });
			},
			({ messages }) => {
				assert.match(JSON.stringify(messages), /steering input/);
				calls.push("steer");
				return fauxAssistantMessage("steered answer ".repeat(64));
			},
			async ({ messages }) => {
				assert.match(JSON.stringify(messages), /later input/);
				assert.doesNotMatch(JSON.stringify(messages), /context summarization assistant/);
				calls.push("later");
				laterStarted.resolve();
				await finishLater.promise;
				return fauxAssistantMessage("later answer ".repeat(64));
			},
			({ messages }) => {
				assert.match(JSON.stringify(messages), /context summarization assistant/);
				assert.match(JSON.stringify(messages), /steered answer/);
				calls.push("compaction");
				return fauxAssistantMessage("queued summary");
			},
		]);
		const first = await branches.submit(
			root.id,
			{ requestId: "first", text: "old input", mode: "followUp" },
			context,
		);
		await started.promise;
		const removed = await branches.queueCompaction(root.id, context);
		assert.equal(await branches.cancelQueuedCompaction(root.id, context), "cancelled");
		assert.equal(await branches.cancelQueuedCompaction(root.id, context), "not-queued");
		const { completion } = await branches.queueCompaction(root.id, context);
		assert.equal((await branches.queueCompaction(root.id, context)).completion, completion);
		const steer = await branches.submit(
			root.id,
			{ requestId: "steer", text: "steering input", mode: "steer" },
			context,
		);
		const later = await branches.submit(
			root.id,
			{ requestId: "later", text: "later input", mode: "followUp" },
			context,
		);
		finishFirst.resolve();
		await laterStarted.promise;
		assert.deepEqual(calls, ["first", "steer", "later"]);
		assert.equal((await later.status(context)).status, "placed");
		finishLater.resolve();
		assert.equal((await first.wait(context)).status, "done");
		assert.equal((await steer.wait(context)).status, "done");
		assert.equal((await later.wait(context)).status, "done");
		assert.deepEqual(await removed.completion, { status: "cancelled" });
		const result = await completion;
		assert.equal(result.status, "compacted");
		assert.deepEqual(calls, ["first", "steer", "later", "compaction"]);
		assert.match(JSON.stringify((await root.context(context)).messages), /queued summary/);
	},
);

void test(
	"a queued compaction does not run on a failed tip even after a successful turn",
	{ timeout: 5000 },
	async (t) => {
		const models = createModels();
		const provider = fauxProvider();
		models.setProvider(provider.provider);
		const registry = createRegistry();
		registry.install(branchRuntimeExtension);
		const harness = await Harness.open(
			new MemoryStorage(),
			{
				models,
				registry,
				settings: {
					...branchSettings,
					retry: { enabled: false },
					compaction: { enabled: false, keepRecentTokens: 20 },
				},
			},
			context,
		);
		const started = Promise.withResolvers<void>();
		const fail = Promise.withResolvers<void>();
		t.after(async () => {
			fail.resolve();
			await harness.close(context);
		});
		const root = await harness.root(context, { agent: { model: { provider: "faux", modelId: "faux-1" } } });
		const branches = new BranchRuntime(harness);
		provider.setResponses([
			fauxAssistantMessage("prior answer ".repeat(64)),
			async () => {
				started.resolve();
				await fail.promise;
				return fauxAssistantMessage("", { stopReason: "error", errorMessage: "fixture failure" });
			},
		]);
		const first = await branches.submit(
			root.id,
			{ requestId: "first", text: "working turn", mode: "followUp" },
			context,
		);
		assert.equal((await first.wait(context)).status, "done");
		const next = await branches.submit(
			root.id,
			{ requestId: "next", text: "failing turn", mode: "followUp" },
			context,
		);
		await started.promise;
		const { completion } = await branches.queueCompaction(root.id, context);
		fail.resolve();
		assert.equal((await next.wait(context)).status, "unanswered");
		assert.deepEqual(await completion, { status: "no-completed-turn" });
		assert.equal(provider.state.callCount, 2);
	},
);

void test(
	"reopening before handoff restores the request, and reopening after it does not start a second task",
	{ timeout: 5000 },
	async (t) => {
		const directory = await mkdtemp(join(tmpdir(), "nest-compaction-reopen-"));
		const store = join(directory, "nest.sqlite");
		const models = createModels();
		const provider = fauxProvider();
		models.setProvider(provider.provider);
		const registry = createRegistry();
		registry.install(branchRuntimeExtension);
		const options = {
			models,
			registry,
			settings: { ...branchSettings, compaction: { enabled: false, keepRecentTokens: 20 } },
		};
		let harness = await Harness.open(await openNodeSqliteStorage(store), options, context);
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const summarizing = Promise.withResolvers<void>();
		const releaseSummary = Promise.withResolvers<void>();
		t.after(async () => {
			release.resolve();
			releaseSummary.resolve();
			try {
				await harness.close(context);
			} finally {
				await rm(directory, { recursive: true, force: true });
			}
		});
		const root = await harness.root(context, { agent: { model: { provider: "faux", modelId: "faux-1" } } });
		const branch = new BranchRuntime(harness);
		provider.setResponses([
			fauxAssistantMessage("prior answer ".repeat(64)),
			async () => {
				started.resolve();
				await release.promise;
				return fauxAssistantMessage("later answer ".repeat(64));
			},
		]);
		const seed = await branch.submit(root.id, { requestId: "seed", text: "seed", mode: "followUp" }, context);
		assert.equal((await seed.wait(context)).status, "done");
		await branch.submit(root.id, { requestId: "later", text: "later", mode: "followUp" }, context);
		await started.promise;
		assert.deepEqual(await branch.requestCompaction(root.id, "recover", context), { status: "queued" });
		const { completion } = await branch.queueCompaction(root.id, context);
		const closing = harness.close(context);
		release.resolve();
		await closing;
		assert.deepEqual(await completion, { status: "failed" });

		provider.setResponses([
			fauxAssistantMessage("recovered answer ".repeat(64)),
			async ({ messages }) => {
				assert.match(JSON.stringify(messages), /context summarization assistant/);
				summarizing.resolve();
				await releaseSummary.promise;
				return fauxAssistantMessage("interrupted summary");
			},
		]);
		harness = await Harness.open(await openNodeSqliteStorage(store), options, context);
		const waiting = new BranchRuntime(harness);
		assert.deepEqual(await waiting.compactionStatus(root.id, "recover", context), { status: "queued" });
		await waiting.restoreCompactions(context);
		await summarizing.promise;
		assert.deepEqual(await waiting.compactionStatus(root.id, "recover", context), { status: "running" });
		const handoffClose = harness.close(context);
		releaseSummary.resolve();
		await handoffClose;

		provider.setResponses([fauxAssistantMessage("summary from the recovered task")]);
		harness = await Harness.open(await openNodeSqliteStorage(store), options, context);
		const transferred = new BranchRuntime(harness);
		assert.deepEqual(await transferred.compactionStatus(root.id, "recover", context), { status: "running" });
		await transferred.restoreCompactions(context);
		await harness.waitForIdle(context);
		const reopened = await harness.conversation(root.id, context);
		assert.ok(reopened);
		const entries = await reopened.entries({}, 20, undefined, context);
		const compactions = entries.items.filter((entry) => CompactionEntry.is(entry));
		assert.equal(compactions.length, 1);
		const recorded = { status: "compacted", entry: compactions[0].id };
		assert.deepEqual(await transferred.compactionStatus(root.id, "recover", context), recorded);
		assert.deepEqual(await transferred.requestCompaction(root.id, "recover", context), recorded);
		const tasks = await harness.commit(
			(tx) => tx.scanTasks({ conversationId: root.id, kind: CompactionTask.definition.name }, 10),
			context,
		);
		assert.equal(tasks.items.length, 1);
	},
);
