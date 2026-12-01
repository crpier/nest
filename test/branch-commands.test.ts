// Verify that ordered commands fence native admission and survive reopening without replaying work.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import {
	CompactionEntry,
	createRegistry,
	defineExtension,
	defineTool,
	Harness,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { obj } from "@earendil-works/pi-schema";
import { BranchRuntime, branchRuntimeExtension, branchSettings } from "../src/branch-runtime.ts";
import { recordSessionStart } from "../src/session-catalog.ts";

const primary = { provider: "faux", modelId: "primary" };
const alternate = { provider: "faux", modelId: "alternate" };
const boundary = defineTool({
	name: "fixture_round",
	description: "Open a steer boundary",
	parameters: obj({}),
	execute: async () => ({ output: [] }),
});

void test(
	"steers stay in the active turn and compact-here and model switch hold later follow-ups in order",
	{ timeout: 8000 },
	async (t) => {
		const fixture = await setup(t);
		const { root, branches } = await fixture.open();
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const calls: Array<string> = [];
		fixture.faux.setResponses([
			async (_request, options, _state, model) => {
				options?.signal?.addEventListener("abort", () => release.resolve(), { once: true });
				calls.push(`first:${model.id}`);
				started.resolve();
				await release.promise;
				return fauxAssistantMessage([fauxToolCall(boundary.name, {})], { stopReason: "toolUse" });
			},
			({ messages }, _options, _state, model) => {
				assert.match(JSON.stringify(messages), /active correction/);
				calls.push(`steer:${model.id}`);
				return fauxAssistantMessage("steered work ".repeat(64));
			},
			({ messages }, _options, _state, model) => {
				assert.match(JSON.stringify(messages.at(-1)), /Run tests/);
				calls.push(`tests:${model.id}`);
				return fauxAssistantMessage("the tests passed ".repeat(64));
			},
			({ messages }, _options, _state, model) => {
				assert.match(JSON.stringify(messages), /context summarization assistant/);
				assert.match(JSON.stringify(messages), /Run tests/);
				calls.push(`compact:${model.id}`);
				return fauxAssistantMessage("tests and earlier work summarized");
			},
			({ messages }, _options, _state, model) => {
				assert.match(JSON.stringify(messages), /tests and earlier work summarized/);
				assert.match(JSON.stringify(messages.at(-1)), /Review the diff/);
				calls.push(`review:${model.id}`);
				return fauxAssistantMessage("Review complete. ".repeat(64));
			},
			({ messages }, _options, _state, model) => {
				assert.match(JSON.stringify(messages), /context summarization assistant/);
				calls.push(`quiet-compact:${model.id}`);
				return fauxAssistantMessage("Last-in-line summary.");
			},
		]);
		await branches.admitPrompt(
			root.id,
			{ requestId: "first", mode: "followUp", text: "Start work" },
			context,
		);
		await started.promise;
		const quietCompaction = await branches.queueCompaction(root.id, context);
		const switchModel = { kind: "switch-model", id: "switch", model: alternate } as const;
		const compact = { kind: "compact-here", id: "compact" } as const;
		await branches.admitPrompt(root.id, { requestId: "tests", mode: "followUp", text: "Run tests" }, context);
		assert.deepEqual(await branches.queueCommand(root.id, compact, context), { status: "queued" });
		assert.deepEqual(await branches.queueCommand(root.id, switchModel, context), {
			status: "queued",
			warning: "uncompacted-context",
		});
		await assert.rejects(
			branches.queueCommand(root.id, { ...switchModel, model: primary }, context),
			/different model/,
		);
		assert.equal(
			(
				await branches.admitPrompt(
					root.id,
					{ requestId: "review", mode: "followUp", text: "Review the diff" },
					context,
				)
			).kind,
			"held",
		);
		assert.equal(
			(
				await branches.admitPrompt(
					root.id,
					{ requestId: "steer", mode: "steer", text: "active correction" },
					context,
				)
			).kind,
			"durable",
		);
		assert.deepEqual((await root.agent(context)).model, primary);
		release.resolve();
		await until(async () => (await branches.lookupPrompt(root.id, "review", context))?.kind === "submission");
		assert.equal((await quietCompaction.completion).status, "compacted");
		await root.waitForIdle(context);
		assert.deepEqual(calls, [
			"first:primary",
			"steer:primary",
			"tests:primary",
			"compact:primary",
			"review:alternate",
			"quiet-compact:alternate",
		]);
		assert.deepEqual(await branches.queueCommand(root.id, switchModel, context), {
			status: "applied",
			model: alternate,
		});
		const result = await branches.queueCommand(root.id, compact, context);
		assert.ok(result?.status === "compacted");
		assert.ok(
			(await root.entries({}, 50, undefined, context)).items.some(
				(entry) => entry.id === result.entry && CompactionEntry.is(entry),
			),
		);
	},
);

void test(
	"an accepted switch whose model disappears marks later prompts not run, with recoverable text",
	{ timeout: 8000 },
	async (t) => {
		const fixture = await setup(t);
		const original = await fixture.open();
		const { root, branches } = original;
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		fixture.faux.setResponses([
			async (_request, options) => {
				options?.signal?.addEventListener("abort", () => release.resolve(), { once: true });
				started.resolve();
				await release.promise;
				return fauxAssistantMessage("Prior work answered.");
			},
		]);
		const prompt = { requestId: "review", mode: "followUp", text: "Keep this draft" } as const;
		const command = { kind: "switch-model", id: "lost-model", model: alternate } as const;
		const first = await branches.submit(
			root.id,
			{ requestId: "first", mode: "followUp", text: "Prior work" },
			context,
		);
		await started.promise;
		await assert.rejects(
			branches.queueCommand(
				root.id,
				{ ...command, model: { provider: "faux", modelId: "missing" } },
				context,
			),
			/not in Nest's configured catalog/,
		);
		assert.equal((await branches.queueCommand(root.id, command, context))?.status, "queued");
		const receipt = await branches.admitPrompt(root.id, prompt, context);
		assert.equal(receipt.kind, "held");
		fixture.models.setProvider(fauxProvider({ models: [{ id: primary.modelId }] }).provider);
		release.resolve();
		assert.equal((await first.wait(context)).status, "done");
		await until(
			async () =>
				(await branches.commandStatus(root.id, command.kind, command.id, context))?.status === "failed",
		);
		await original.close();
		const reopened = await fixture.open();
		assert.deepEqual(await reopened.branches.queueCommand(root.id, command, context), {
			status: "failed",
			reason: "model-unavailable",
		});
		assert.deepEqual(await reopened.branches.heldPromptStatus(root.id, prompt.requestId, context), {
			status: "cancelled",
			reason: "model-switch-failed",
			switchRequestId: command.id,
			text: prompt.text,
		});
		assert.deepEqual(await reopened.branches.admitPrompt(root.id, prompt, context), receipt);
		assert.deepEqual((await reopened.root.agent(context)).model, primary);
		assert.equal(fixture.faux.state.callCount, 1);
		assert.ok(
			!(await reopened.root.entries({}, 50, undefined, context)).items.some(({ model }) =>
				model?.some(({ role, content }) => role === "user" && content === prompt.text),
			),
		);
	},
);

void test(
	"the ordered fence survives reopen after native compaction has started",
	{ timeout: 8000 },
	async (t) => {
		const fixture = await setup(t);
		const opened = await fixture.open();
		const { root, branches } = opened;
		const beganCompact = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		fixture.faux.setResponses([
			fauxAssistantMessage("Old answer ".repeat(64)),
			fauxAssistantMessage("New answer ".repeat(64)),
			async (_request, options) => {
				options?.signal?.addEventListener("abort", () => release.resolve(), { once: true });
				beganCompact.resolve();
				await release.promise;
				return fauxAssistantMessage("Summary produced before shutdown.");
			},
		]);
		for (const id of ["first", "second"]) {
			const sent = await branches.submit(
				root.id,
				{ requestId: id, mode: "followUp", text: `Fixture ${id}` },
				context,
			);
			assert.equal((await sent.wait(context)).status, "done");
		}
		const compact = { kind: "compact-here", id: "compact-then-reopen" } as const;
		const model = { kind: "switch-model", id: "switch-then-reopen", model: alternate } as const;
		await branches.queueCommand(root.id, compact, context);
		await beganCompact.promise;
		assert.deepEqual(await branches.commandStatus(root.id, compact.kind, compact.id, context), {
			status: "running",
		});
		await branches.queueCommand(root.id, model, context);
		const review = await branches.admitPrompt(
			root.id,
			{ requestId: "review", text: "Review after reopen", mode: "followUp" },
			context,
		);
		assert.equal(review.kind, "held");
		const closing = opened.close();
		release.resolve();
		await closing;
		fixture.faux.setResponses([
			({ messages }, _options, _state, selected) => {
				assert.match(JSON.stringify(messages), /context summarization assistant/);
				assert.equal(selected.id, primary.modelId);
				return fauxAssistantMessage("Summary recovered once.");
			},
			({ messages }, _options, _state, selected) => {
				assert.match(JSON.stringify(messages.at(-1)), /Review after reopen/);
				assert.equal(selected.id, alternate.modelId);
				return fauxAssistantMessage("Reviewed once.");
			},
		]);
		const reopened = await fixture.open();
		await until(
			async () => (await reopened.branches.lookupPrompt(root.id, "review", context))?.kind === "submission",
		);
		await reopened.root.waitForIdle(context);
		assert.equal((await reopened.branches.queueCommand(root.id, model, context))?.status, "applied");
		assert.equal((await reopened.branches.queueCommand(root.id, compact, context))?.status, "compacted");
		const entries = (await reopened.root.entries({}, 50, undefined, context)).items;
		assert.equal(entries.filter(CompactionEntry.is).length, 1);
		assert.equal(
			entries.filter(({ model }) =>
				model?.some(({ role, content }) => role === "user" && content === "Review after reopen"),
			).length,
			1,
		);
		assert.equal(fixture.faux.state.callCount, 5);
	},
);

void test(
	"a failed ordered compaction does not cancel an independent model switch",
	{ timeout: 8000 },
	async (t) => {
		const fixture = await setup(t);
		const { root, branches } = await fixture.open();
		const compactStarted = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		fixture.faux.setResponses([
			fauxAssistantMessage("Old material ".repeat(64)),
			fauxAssistantMessage("New material ".repeat(64)),
			async (_request, options) => {
				options?.signal?.addEventListener("abort", () => release.resolve(), { once: true });
				compactStarted.resolve();
				await release.promise;
				return fauxAssistantMessage("", { stopReason: "error", errorMessage: "Unauthorized" });
			},
			(_request, _options, _state, model) => {
				assert.equal(model.id, alternate.modelId);
				return fauxAssistantMessage("Run on the new model.");
			},
		]);
		for (const id of ["first", "second"]) {
			const sent = await branches.submit(
				root.id,
				{ requestId: id, mode: "followUp", text: `Fixture ${id}` },
				context,
			);
			assert.equal((await sent.wait(context)).status, "done");
		}
		const compact = { kind: "compact-here", id: "failed" } as const;
		const model = { kind: "switch-model", id: "independent", model: alternate } as const;
		await branches.queueCommand(root.id, compact, context);
		await compactStarted.promise;
		await branches.queueCommand(root.id, model, context);
		await branches.admitPrompt(
			root.id,
			{ requestId: "review", text: "Still review", mode: "followUp" },
			context,
		);
		release.resolve();
		await until(async () => (await branches.lookupPrompt(root.id, "review", context))?.kind === "submission");
		await root.waitForIdle(context);
		assert.deepEqual(await branches.queueCommand(root.id, compact, context), { status: "failed" });
		assert.deepEqual(await branches.queueCommand(root.id, model, context), {
			status: "applied",
			model: alternate,
			warning: "uncompacted-context",
		});
		assert.equal(fixture.faux.state.callCount, 4);
	},
);

void test(
	"Stop aborts a running ordered compaction and withdraws its queued successors",
	{ timeout: 8000 },
	async (t) => {
		const fixture = await setup(t);
		const { root, branches } = await fixture.open();
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		fixture.faux.setResponses([
			fauxAssistantMessage("Prior output ".repeat(64)),
			fauxAssistantMessage("Next output ".repeat(64)),
			async (_request, options) => {
				options?.signal?.addEventListener("abort", () => release.resolve(), { once: true });
				started.resolve();
				await release.promise;
				return fauxAssistantMessage("Do not publish after Stop.");
			},
		]);
		for (const id of ["one", "two"]) {
			const sent = await branches.submit(root.id, { requestId: id, text: id, mode: "followUp" }, context);
			assert.equal((await sent.wait(context)).status, "done");
		}
		const compact = { kind: "compact-here", id: "stop-compact" } as const;
		const model = { kind: "switch-model", id: "stop-switch", model: alternate } as const;
		await branches.queueCommand(root.id, compact, context);
		await started.promise;
		await branches.queueCommand(root.id, model, context);
		await branches.admitPrompt(
			root.id,
			{ requestId: "later", text: "Do not run", mode: "followUp" },
			context,
		);
		await branches.stop(root.id, context);
		await until(
			async () =>
				(await branches.commandStatus(root.id, compact.kind, compact.id, context))?.status === "cancelled",
		);
		assert.deepEqual(await branches.commandStatus(root.id, model.kind, model.id, context), {
			status: "cancelled",
			reason: "stopped",
		});
		assert.deepEqual(await branches.heldPromptStatus(root.id, "later", context), {
			status: "cancelled",
			reason: "stopped",
		});
		assert.deepEqual((await root.agent(context)).model, primary);
		assert.equal((await root.entries({}, 50, undefined, context)).items.filter(CompactionEntry.is).length, 0);
	},
);

async function setup(t: TestContext) {
	const directory = await mkdtemp(join(tmpdir(), "nest-commands-"));
	const models = createModels();
	const faux = fauxProvider({ models: [{ id: primary.modelId }, { id: alternate.modelId }] });
	models.setProvider(faux.provider);
	let harness: Harness | undefined;
	t.after(async () => {
		await harness?.close(context);
		await rm(directory, { recursive: true, force: true });
	});
	return {
		models,
		faux,
		async open() {
			const registry = createRegistry();
			registry.install(branchRuntimeExtension);
			registry.install(defineExtension({ name: "nest.command-fixture", tools: [boundary] }));
			const storage = await openNodeSqliteStorage(join(directory, "commands.sqlite"));
			const opened = await Harness.open(
				storage,
				{
					models,
					registry,
					settings: { ...branchSettings, compaction: { enabled: false, keepRecentTokens: 20 } },
				},
				context,
			);
			harness = opened;
			const root = await opened.root(context, {
				agent: { cwd: directory, model: primary },
				init: recordSessionStart,
			});
			opened.resume();
			return {
				root,
				branches: new BranchRuntime(opened, undefined, models),
				close: () => opened.close(context),
			};
		},
	};
}

async function until(check: () => Promise<boolean>) {
	for (let attempt = 0; attempt < 300; attempt++) {
		if (await check()) {
			return;
		}
		await delay(5);
	}
	assert.fail("Expected command state was not reached");
}
