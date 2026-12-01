import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { TestContext } from "node:test";
import { awaitWithContext, BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import {
	AgentDoc,
	createRegistry,
	defineExtension,
	defineTool,
	GenerationTask,
	Harness,
	hook,
	MemoryStorage,
} from "@earendil-works/pi-durable";
import type { Extension } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { obj } from "@earendil-works/pi-schema";
import { BranchRuntime, branchRuntimeExtension, branchSettings } from "../src/branch-runtime.ts";
import { recordSessionStart, SessionCatalog } from "../src/session-catalog.ts";

const model = { provider: "faux", modelId: "faux-1" };

void test(
	"a queued tip fork commits at the completed turn before the next prompt starts",
	{ timeout: 10_000 },
	async (t) => {
		const { harness, source, branches, entered, release, setResponses, send } = await setup(t);
		const order: Array<string> = [];
		const observer = harness.observeCommits({
			advance: ({ changes }) => {
				for (const change of changes) {
					if (change.type === "conversation" && change.value.parent?.conversationId === source.id) {
						order.push("fork");
					}
					if (
						change.type === "entry" &&
						change.value.conversationId === source.id &&
						change.value.model?.some((message) => message.role === "user" && message.content === "B")
					) {
						order.push("B placed");
					}
				}
			},
			end: () => {},
		});
		t.after(() => observer.detach());
		setResponses([
			fauxAssistantMessage("A finished."),
			async (request) => {
				const outcome = await branches.forkStatus(source.id, "fork-a", context);
				assert.equal(outcome?.status, "forked");
				assert.equal(request.messages.at(-1)?.content, "B");
				return fauxAssistantMessage("B finished.");
			},
			(request) => {
				assert.equal(request.messages.at(-1)?.content, "C");
				assert.equal(
					request.messages.some((message) => message.content === "B"),
					false,
				);
				return fauxAssistantMessage("C finished.");
			},
		]);
		const a = await send("A");
		await entered;
		assert.deepEqual(await branches.forkTip(source.id, { id: "fork-a" }, context), { status: "queued" });
		await branches.forkTip(source.id, { id: "cancel-me" }, context);
		assert.deepEqual(await branches.cancelFork(source.id, "cancel-me", context), {
			status: "cancelled",
			reason: "requested",
		});
		const alternate = { ...model, modelId: "alternate-model" };
		assert.deepEqual(await branches.forkTip(source.id, { id: "another-fork", model: alternate }, context), {
			status: "queued",
			model: alternate,
		});
		const b = await send("B");
		release();
		assert.equal((await a.wait(context)).status, "done");
		const bOutcome = await b.wait(context);
		assert.equal(bOutcome.status, "done", JSON.stringify(bOutcome));
		assert.deepEqual(order, ["fork", "fork", "B placed"]);
		const child = await branches.forkStatus(source.id, "fork-a", context);
		const other = await branches.forkStatus(source.id, "another-fork", context);
		assert.ok(child?.status === "forked" && other?.status === "forked");
		assert.equal(child.at, other.at);
		assert.notEqual(child.branch, other.branch);
		assert.deepEqual((await harness.snapshot(AgentDoc, child.branch, context))?.model, model);
		assert.deepEqual((await harness.snapshot(AgentDoc, other.branch, context))?.model, alternate);
		const grandchild = await branches.forkTip(other.branch, { id: "fork-inherited-tip" }, context);
		assert.ok(grandchild.status === "forked");
		assert.equal(grandchild.at, other.at);
		assert.deepEqual((await harness.snapshot(AgentDoc, grandchild.branch, context))?.model, alternate);
		assert.deepEqual(await branches.forkTip(source.id, { id: "fork-a" }, context), child);
		const conversation = await harness.conversation(child.branch, context);
		assert.ok(conversation);
		const history = await conversation.entries({}, 20, undefined, context);
		assert.equal(history.items[0]?.id, child.at);
		assert.match(JSON.stringify(history.items), /A finished/);
		assert.doesNotMatch(JSON.stringify(history.items), /B finished/);
		const c = await branches.submit(child.branch, { text: "C", requestId: "C", mode: "followUp" }, context);
		assert.equal((await c.wait(context)).status, "done");
		assert.doesNotMatch(
			JSON.stringify((await source.entries({}, 20, undefined, context)).items),
			/C finished/,
		);
	},
);

void test(
	"Stop cancels the queued fork and prompt, without falling back to history",
	{ timeout: 10_000 },
	async (t) => {
		const { harness, source, branches, entered, send } = await setup(t);
		const a = await send("A");
		await entered;
		await branches.forkTip(source.id, { id: "fork-a" }, context);
		const b = await send("B");
		await branches.stop(source.id, context);
		assert.equal((await a.status(context)).status, "unanswered");
		assert.equal((await b.status(context)).status, "unanswered");
		assert.deepEqual(await branches.forkStatus(source.id, "fork-a", context), {
			status: "cancelled",
			reason: "turn-did-not-complete",
		});
		assert.deepEqual(await branches.forkTip(source.id, { id: "fork-a" }, context), {
			status: "cancelled",
			reason: "turn-did-not-complete",
		});
		await assert.rejects(branches.forkTip(source.id, { id: "idle" }, context), /Tip is not a completed turn/);
		assert.equal(await conversationCount(harness), 1);
	},
);

void test(
	"Stop after the answer commits still cancels a fork that has not started",
	{ timeout: 10_000 },
	async (t) => {
		const answered = Promise.withResolvers<void>();
		const never = Promise.withResolvers<never>();
		const barrier = defineExtension({
			name: "hold-before-fork",
			hooks: [
				hook(GenerationTask, {
					afterRun: async (_run, _api, ctx) => {
						answered.resolve();
						return awaitWithContext(never.promise, ctx);
					},
				}),
			],
		});
		const { harness, source, branches, entered, release, setResponses, send } = await setup(t, [barrier]);
		setResponses([fauxAssistantMessage("A finished.")]);
		const a = await send("A");
		await entered;
		await branches.forkTip(source.id, { id: "fork-a" }, context);
		release();
		await answered.promise;
		assert.equal((await a.status(context)).status, "done");
		await branches.stop(source.id, context);
		assert.deepEqual(await branches.forkStatus(source.id, "fork-a", context), {
			status: "cancelled",
			reason: "turn-did-not-complete",
		});
		assert.equal(await conversationCount(harness), 1);
	},
);

void test(
	"runtime failure withdraws queued input and a later successful turn cannot resolve the old fork",
	{ timeout: 10_000 },
	async (t) => {
		const { harness, source, branches, entered, release, setResponses, send } = await setup(t);
		setResponses([
			fauxAssistantMessage([], { stopReason: "error", errorMessage: "offline fixture failure" }),
			fauxAssistantMessage("Recovery completed."),
		]);
		const a = await send("A");
		await entered;
		await branches.forkTip(source.id, { id: "fork-a" }, context);
		const b = await send("B");
		release();
		assert.match(JSON.stringify(await a.wait(context)), /model_error/);
		assert.match(JSON.stringify(await b.wait(context)), /run_failed/);
		assert.equal((await (await send("recover")).wait(context)).status, "done");
		await source.waitForIdle(context);
		assert.deepEqual(await branches.forkStatus(source.id, "fork-a", context), {
			status: "cancelled",
			reason: "turn-did-not-complete",
		});
		assert.equal(await conversationCount(harness), 1);
		assert.equal((await branches.forkTip(source.id, { id: "valid-idle-tip" }, context)).status, "forked");
	},
);

void test(
	"two pending steers share the next model request; queued prompts keep separate turns",
	{ timeout: 10_000 },
	async (t) => {
		const { source, branches, entered, release, setResponses, send } = await setup(t);
		setResponses([
			(request) => {
				const input = request.messages.filter((message) => message.role === "user");
				assert.deepEqual(
					input.map((message) => message.content),
					["A", "first steer", "second steer"],
				);
				return fauxAssistantMessage("A steered.");
			},
			(request) => {
				assert.equal(request.messages.at(-1)?.content, "B");
				return fauxAssistantMessage("B finished.");
			},
			(request) => {
				assert.equal(request.messages.at(-1)?.content, "C");
				return fauxAssistantMessage("C finished.");
			},
		]);
		const a = await send("A");
		await entered;
		const first = await branches.submit(
			source.id,
			{ text: "first steer", requestId: "steer1", mode: "steer" },
			context,
		);
		const second = await branches.submit(
			source.id,
			{ text: "second steer", requestId: "steer2", mode: "steer" },
			context,
		);
		const b = await send("B");
		const c = await send("C");
		release();
		for (const submission of [a, first, second, b, c]) {
			const outcome = await submission.wait(context);
			assert.equal(outcome.status, "done", JSON.stringify(outcome));
		}
	},
);

for (const position of ["before SQLite", "after SQLite"] as const) {
	void test(
		`SIGKILL ${position} on the fork commit recovers one child and one outcome`,
		{ timeout: 15_000 },
		async (t) => {
			const directory = await mkdtemp(join(tmpdir(), "nest-tip-fork-"));
			const worker = fork(new URL("./fixtures/fork-crash.ts", import.meta.url), [directory, position], {
				stdio: ["ignore", "ignore", "inherit", "ipc"],
				execArgv: [],
			});
			const exit = once(worker, "exit");
			let closeHarness: (() => Promise<void>) | undefined = undefined;
			t.after(async () => {
				worker.kill("SIGKILL");
				await exit;
				await closeHarness?.();
				await rm(directory, { recursive: true, force: true });
			});
			const reached = await Promise.race([
				once(worker, "message").then(([message]: Array<unknown>) => {
					assert.ok(typeof message === "string");
					return message;
				}),
				exit.then(([code, signal]) => assert.fail(`Worker exited before the fork commit: ${code} ${signal}`)),
			]);
			assert.equal(reached, "fork-commit");
			assert.equal(worker.kill("SIGKILL"), true);
			assert.equal((await exit)[1], "SIGKILL");

			const provider = fauxProvider();
			provider.setResponses([fauxAssistantMessage("B recovered.")]);
			const models = createModels();
			models.setProvider(provider.provider);
			const registry = createRegistry();
			registry.install(branchRuntimeExtension);
			const harness = await Harness.open(
				await openNodeSqliteStorage(join(directory, "branch.sqlite")),
				{ models, registry, settings: branchSettings },
				context,
			);
			closeHarness = () => harness.close(context);
			const source = await harness.root(context);
			await source.waitForIdle(context);
			const branches = new BranchRuntime(harness);
			const outcome = await branches.forkStatus(source.id, "fork-a", context);
			assert.ok(outcome?.status === "forked");
			assert.deepEqual(await branches.forkTip(source.id, { id: "fork-a" }, context), outcome);
			assert.equal(await conversationCount(harness), 2);
			const sessions = new SessionCatalog(harness);
			assert.deepEqual((await sessions.sessionTree(outcome.branch, context))?.branches, [
				{ id: outcome.branch, parent: source.id, at: outcome.at },
			]);
			assert.equal(
				(
					await branches.forkHistorical(
						source.id,
						{ id: "historical-after-restart", at: outcome.at },
						context,
					)
				).status,
				"forked",
			);
			const child = await harness.conversation(outcome.branch, context);
			assert.ok(child);
			assert.match(JSON.stringify((await child.entries({}, 20, undefined, context)).items), /A finished/);
			assert.match(JSON.stringify((await source.entries({}, 20, undefined, context)).items), /B recovered/);
		},
	);
}

void test(
	"fork a visible completed turn while a later one runs, or fork an empty session start",
	{ timeout: 10_000 },
	async (t) => {
		const { harness, source, branches, entered, release, setResponses, send } = await setup(t);
		const laterStarted = Promise.withResolvers<void>();
		const finishLater = Promise.withResolvers<void>();
		t.after(() => finishLater.resolve());
		setResponses([
			fauxAssistantMessage("A finished."),
			async () => {
				laterStarted.resolve();
				await finishLater.promise;
				return fauxAssistantMessage([], { stopReason: "error", errorMessage: "Failed B" });
			},
		]);
		const first = await send("A");
		await entered;
		await branches.forkTip(source.id, { id: "remember-A" }, context);
		release();
		assert.equal((await first.wait(context)).status, "done");
		await source.waitForIdle(context);
		const last = await branches.forkStatus(source.id, "remember-A", context);
		assert.ok(last?.status === "forked");
		const inherited = await branches.forkHistorical(last.branch, { id: "inherited-A", at: last.at }, context);
		assert.ok(inherited.status === "forked");
		const b = await send("B");
		await laterStarted.promise;
		const historical = await branches.forkHistorical(source.id, { id: "historical-A", at: last.at }, context);
		assert.ok(historical.status === "forked");
		assert.deepEqual(
			await branches.forkHistorical(source.id, { id: "historical-A", at: last.at }, context),
			historical,
		);
		const child = await harness.conversation(historical.branch, context);
		assert.ok(child);
		const snapshot = await child.entries({}, 20, undefined, context);
		assert.match(JSON.stringify(snapshot.items), /A finished/);
		assert.doesNotMatch(JSON.stringify(snapshot.items), /Failed B/);
		finishLater.resolve();
		const failed = await b.wait(context);
		assert.ok(failed.status === "unanswered" && failed.entry);
		await assert.rejects(
			branches.forkHistorical(source.id, { id: "failed-B", at: failed.entry }, context),
			/not a completed turn/,
		);
		await assert.rejects(
			branches.forkHistorical(historical.branch, { id: "invisible-B", at: failed.entry }, context),
			/not visible/,
		);
		await source.waitForIdle(context);
		await source.configure({ model: { provider: "faux", modelId: "current-model" } }, context);
		const old = await branches.forkHistorical(source.id, { id: "old-model", at: last.at }, context);
		assert.ok(old.status === "forked");
		assert.deepEqual((await harness.snapshot(AgentDoc, old.branch, context))?.model, model);
		const start = await branches.forkStart(old.branch, { id: "from-start" }, context);
		assert.ok(start.status === "forked");
		const empty = await harness.conversation(start.branch, context);
		assert.ok(empty);
		const emptyHistory = await empty.entries({}, 20, undefined, context);
		assert.deepEqual(
			emptyHistory.items.map((entry) => entry.kind),
			["nest.session-start"],
		);
		assert.deepEqual((await harness.snapshot(AgentDoc, empty.id, context))?.model, model);
		const sessions = new SessionCatalog(harness);
		assert.deepEqual(await sessions.sessionTree(empty.id, context), {
			root: source.id,
			start: start.at,
			branches: [
				{ id: last.branch, parent: source.id, at: last.at },
				{ id: inherited.branch, parent: last.branch, at: last.at },
				{ id: historical.branch, parent: source.id, at: last.at },
				{ id: old.branch, parent: source.id, at: last.at },
				{ id: start.branch, parent: old.branch, at: start.at },
			],
		});
	},
);

async function conversationCount(harness: Harness): Promise<number> {
	return harness.commit(async (tx) => (await tx.scanConversations({}, 10)).items.length, context);
}

async function setup(t: TestContext, extensions: ReadonlyArray<Extension> = []) {
	const gate = Promise.withResolvers<void>();
	const entered = Promise.withResolvers<void>();
	const hold = defineTool({
		name: "hold",
		description: "Wait on a controlled turn boundary fixture.",
		parameters: obj({}),
		execute: async (_args, _api, ctx) => {
			entered.resolve();
			await awaitWithContext(gate.promise, ctx);
			return { output: [{ type: "text", text: "Released." }] };
		},
	});
	const provider = fauxProvider();
	const models = createModels();
	models.setProvider(provider.provider);
	const registry = createRegistry();
	registry.install(branchRuntimeExtension);
	registry.install(defineExtension({ name: "fork-fixture", tools: [hold] }));
	for (const extension of extensions) {
		registry.install(extension);
	}
	const harness = await Harness.open(
		new MemoryStorage(),
		{ models, registry, settings: { ...branchSettings, retry: { enabled: false } } },
		context,
	);
	t.after(async () => {
		gate.resolve();
		await harness.close(context);
	});
	const source = await harness.root(context, { agent: { model }, init: recordSessionStart });
	const branches = new BranchRuntime(harness);
	function setResponses(tail: Array<FauxResponseStep>) {
		provider.setResponses([
			fauxAssistantMessage([fauxToolCall("hold", {})], { stopReason: "toolUse" }),
			...tail,
		]);
	}
	setResponses([]);
	return {
		harness,
		source,
		branches,
		entered: entered.promise,
		release: gate.resolve,
		setResponses,
		send: (text: string) => branches.submit(source.id, { text, requestId: text, mode: "followUp" }, context),
	};
}
