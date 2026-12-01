// Verify committed telemetry survives a restart without exposing stored payloads.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import {
	AssistantEntry,
	CompactionEntry,
	createRegistry,
	defineExtension,
	defineTool,
	Harness,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { obj } from "@earendil-works/pi-schema";
import { ConversationTelemetry } from "../src/conversation-telemetry.ts";

void test(
	"per-message usage survives reopen and child history does not charge inherited spend",
	{ timeout: 10_000 },
	async (t) => {
		const cwd = await mkdtemp(join(tmpdir(), "nest-telemetry-"));
		const store = join(cwd, "durable.sqlite");
		let harness: Harness | undefined;
		t.after(async () => {
			try {
				await harness?.close(context);
			} finally {
				await rm(cwd, { recursive: true, force: true });
			}
		});
		const models = createModels();
		const provider = fauxProvider();
		models.setProvider(provider.provider);
		const registry = createRegistry();
		const usage = {
			input: 22,
			output: 3,
			cacheRead: 8,
			cacheWrite: 2,
			reasoning: 0,
			totalTokens: 35,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		};
		const probe = defineTool({
			name: "probe_metered",
			description: "Record fixture usage",
			parameters: obj({}),
			execute: async () => ({
				usage,
				output: [{ type: "text", text: "PRIVATE_TOOL_CONTENT" }],
				diagnostics: [{ severity: "warn", code: "fixture_warning", message: "PRIVATE_TOOL_WARNING" }],
			}),
		});
		registry.install(defineExtension({ name: "nest.telemetry-probe", tools: [probe] }));
		provider.setResponses([
			fauxAssistantMessage([fauxToolCall(probe.name, {})], { stopReason: "toolUse" }),
			{
				...fauxAssistantMessage("PRIVATE_ASSISTANT_CONTENT"),
				diagnostics: [
					{
						type: "fixture_provider",
						timestamp: 42,
						details: { private: "RAW_PAYLOAD" },
						error: { code: "E_FIXTURE", message: "RAW_PROVIDER_ERROR" },
					},
				],
			},
		]);
		const options = { models, registry };
		harness = await Harness.open(await openNodeSqliteStorage(store), options, context);
		const root = await harness.root(context, { agent: { model: { provider: "faux", modelId: "faux-1" } } });
		harness.resume();
		const turn = await root.submit({ type: "input", content: "PRIVATE_USER_CONTENT" }, context);
		assert.equal((await turn.wait(context)).status, "done");
		await root.waitForIdle(context);
		const answer = (await root.entries({}, 1, undefined, context)).items[0]?.id;
		assert.ok(answer);
		const fork = await root.fork(answer, { ownership: { kind: "ownerless" } }, context);
		await harness.close(context);
		harness = await Harness.open(await openNodeSqliteStorage(store), options, context);
		const read = new ConversationTelemetry(harness);
		const summary = await read.summary(root.id, context);
		assert.ok(summary);
		assert.deepEqual(summary.usage.tools[probe.name], usage);
		assert.ok(summary.usage.models["faux/faux-1"].output > 0);
		assert.deepEqual((await read.summary(fork.id, context))?.usage, { models: {}, tools: {} });
		const latest = await read.read(fork.id, {}, 1, undefined, context);
		const measured = latest?.items[0];
		assert.equal(measured?.kind, "model");
		assert.equal(measured.entry, answer);
		assert.equal(measured.conversation, root.id);
		assert.equal(measured.usage.reasoning, undefined);
		assert.equal(typeof measured.usage.cacheRead, "number");
		assert.deepEqual(measured.diagnostics, [{ type: "fixture_provider", timestamp: 42, code: "E_FIXTURE" }]);
		assert.ok(latest?.next);
		const next = await read.read(fork.id, {}, 5, latest.next, context);
		const tool = next?.items.find(({ kind }) => kind === "tool");
		assert.equal(tool?.kind, "tool");
		assert.equal(tool.usage?.reasoning, 0);
		assert.deepEqual(tool.diagnostics, [{ severity: "warn", code: "fixture_warning" }]);
		assert.doesNotMatch(JSON.stringify([latest, next, summary]), /PRIVATE_|RAW_/);
	},
);

void test("cache estimates require evidence of reuse and stay local to the branch across reopen", async (t) => {
	const cwd = await mkdtemp(join(tmpdir(), "nest-cache-estimate-"));
	const store = join(cwd, "durable.sqlite");
	const models = createModels();
	const provider = fauxProvider();
	models.setProvider(provider.provider);
	const options = { models, registry: createRegistry() };
	let harness = await Harness.open(await openNodeSqliteStorage(store), options, context);
	t.after(async () => {
		try {
			await harness.close(context);
		} finally {
			await rm(cwd, { recursive: true, force: true });
		}
	});
	const root = await harness.root(context, { agent: { model: { provider: "faux", modelId: "faux-1" } } });
	harness.resume();
	// Faux streaming replaces usage with synthetic counters; seed the durable entries directly.
	const answerWithCache = async (cacheRead: number, model = "faux-1", conversation = root.id) => {
		const message = fauxAssistantMessage("fixture answer");
		return harness.commit(async (tx) => {
			const entry = await tx.appendEntry(AssistantEntry, conversation, {
				model: [
					{
						...message,
						provider: "faux",
						model,
						usage: { ...message.usage, input: 3000 - cacheRead, cacheRead, totalTokens: 3001 },
					},
				],
			});
			return entry.id;
		}, context);
	};
	await answerWithCache(0);
	await answerWithCache(0);
	await answerWithCache(3000);
	await answerWithCache(1976); // Exactly 1,024 lost: below the reporting threshold.
	await answerWithCache(1500); // A partial hit can still be a miss.
	const answer = await answerWithCache(0);
	const fork = await root.fork(answer, { ownership: { kind: "ownerless" } }, context);
	const read = new ConversationTelemetry(harness);
	assert.deepEqual(await read.cacheEstimate(root.id, context), {
		estimatedMisses: 2,
		estimatedMissedTokens: 4500,
		latest: { entry: answer, message: 0, estimatedMissedTokens: 3000 },
	});
	assert.deepEqual(await read.cacheEstimate(fork.id, context), {
		estimatedMisses: 0,
		estimatedMissedTokens: 0,
		latest: undefined,
	});
	await answerWithCache(0, "faux-1", fork.id);
	assert.equal((await read.cacheEstimate(fork.id, context))?.estimatedMisses, 0);
	await answerWithCache(0, "faux-2");
	await answerWithCache(0, "faux-2");
	await answerWithCache(3000, "faux-2");
	await harness.commit(async (tx) => {
		await tx.appendEntry(CompactionEntry, root.id, { data: { reason: "manual" }, head: answer });
	}, context);
	await answerWithCache(0, "faux-2");
	await answerWithCache(3000, "faux-2");
	await root.reset(undefined, context);
	await answerWithCache(0, "faux-2");
	await answerWithCache(0, "faux-2");
	await harness.close(context);
	harness = await Harness.open(await openNodeSqliteStorage(store), options, context);
	assert.deepEqual(await new ConversationTelemetry(harness).cacheEstimate(root.id, context), {
		estimatedMisses: 2,
		estimatedMissedTokens: 4500,
		latest: undefined,
	});
});
