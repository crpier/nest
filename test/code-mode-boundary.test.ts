// Prove why handing off a script cannot keep the foreground tool's Durable authority alive.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import {
	createRegistry,
	defineExtension,
	defineTool,
	Harness,
	MemoryStorage,
} from "@earendil-works/pi-durable";
import type { NestedToolExecutionResult } from "@earendil-works/pi-durable";
import { obj } from "@earendil-works/pi-schema";

void test(
	"a foreground tool cannot dispatch an inner tool after it settles, even with a fresh context",
	{ timeout: 10_000 },
	async (t) => {
		let calls = 0;
		const captured = Promise.withResolvers<() => Promise<NestedToolExecutionResult>>();
		const inner = defineTool({
			name: "probe_inner",
			description: "Record a test call",
			parameters: obj({}),
			callers: ["tools"],
			execute: async () => {
				calls++;
				return { output: [{ type: "text", text: "inner completed" }] };
			},
		});
		const foreground = defineTool({
			name: "probe_foreground",
			description: "Return while a hypothetical script keeps running",
			parameters: obj({}),
			execute: async (_args, api, invocation) => {
				const before = await api.executeTool(inner.name, {}, invocation);
				assert.equal(before.isError, false);
				assert.equal(before.structuredOutput, "inner completed");
				captured.resolve(() => api.executeTool(inner.name, {}, context));
				return { output: [{ type: "text", text: "foreground returned" }] };
			},
		});
		const faux = fauxProvider();
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall(foreground.name, {})], { stopReason: "toolUse" }),
			fauxAssistantMessage("Foreground turn completed."),
		]);
		const models = createModels();
		models.setProvider(faux.provider);
		const registry = createRegistry();
		registry.install(defineExtension({ name: "nest.probe.code-mode-boundary", tools: [foreground, inner] }));
		const harness = await Harness.open(new MemoryStorage(), { models, registry }, context);
		t.after(() => harness.close(context));
		const root = await harness.root(context, { agent: { model: { provider: "faux", modelId: "faux-1" } } });
		harness.resume();
		const turn = await root.submit({ type: "input", content: "Run the foreground probe" }, context);
		assert.equal((await turn.wait(context)).status, "done");
		const late = await captured.promise;
		await assert.rejects(late(), /Tool call .* has settled/);
		assert.equal(calls, 1);
	},
);
