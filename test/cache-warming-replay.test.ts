// Prove which parts of a Durable request can be replayed through public Pi AI APIs.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { getCacheWarmingRequestOptions, InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import type { Models } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { defineExtension, defineTool, GenerationTask, hook, ProviderDoc } from "@earendil-works/pi-durable";
import { obj } from "@earendil-works/pi-schema";
import { openBackend } from "../src/backend.ts";

void test(
	"replay keeps the prepared prefix and cache identity during a tool call without admitting work",
	{ timeout: 8000 },
	async (t) => {
		const directory = await mkdtemp(join(tmpdir(), "nest-warm-"));
		const faux = fauxProvider();
		const models = createModels();
		models.setProvider(faux.provider);
		const { captured, instrumented } = captureRequest(models);
		const toolStarted = Promise.withResolvers<void>();
		const toolReleased = Promise.withResolvers<void>();
		const seen = new Array<{
			transcript: string;
			sessionId: string | undefined;
			disableContinuation: boolean | undefined;
			cap: number | undefined;
			retries: number | undefined;
		}>();
		let toolCalls = 0;
		let requestHooks = 0;
		const tool = defineTool({
			name: "hold_warm_fixture",
			description: "Hold a real turn while the replay runs",
			parameters: obj({}),
			execute: async () => {
				toolCalls++;
				toolStarted.resolve();
				await toolReleased.promise;
				return { output: [] };
			},
		});
		const extension = defineExtension({
			name: "nest.warming-proof",
			tools: [tool],
			hooks: [
				hook(GenerationTask, {
					beforeRequest: ({ messages }) => {
						requestHooks++;
						return {
							messages: [
								...messages,
								{ role: "user", content: "Fixture context added by beforeRequest", timestamp: 123 },
							],
						};
					},
				}),
			],
		});
		faux.setResponses([
			(transcript, options) => {
				seen.push({
					transcript: JSON.stringify(transcript),
					sessionId: options?.sessionId,
					disableContinuation: options?.disableContinuation,
					cap: options?.maxTokens,
					retries: options?.maxRetries,
				});
				return fauxAssistantMessage([fauxToolCall(tool.name, {})], { stopReason: "toolUse" });
			},
			(transcript, options) => {
				seen.push({
					transcript: JSON.stringify(transcript),
					sessionId: options?.sessionId,
					disableContinuation: options?.disableContinuation,
					cap: options?.maxTokens,
					retries: options?.maxRetries,
				});
				return fauxAssistantMessage([fauxToolCall(tool.name, {})], { stopReason: "toolUse" });
			},
			fauxAssistantMessage("Real turn completed"),
		]);
		const backend = await openBackend(directory, {
			directory,
			models: instrumented,
			agent: {
				cwd: directory,
				model: { provider: faux.getModel().provider, modelId: faux.getModel().id },
			},
			extensions: [extension],
		});
		t.after(async () => {
			toolReleased.resolve();
			await backend.close();
			await rm(directory, { recursive: true, force: true });
		});
		const { root, api, harness } = backend;
		await api.branches.admitPrompt(
			root.id,
			{ requestId: "warm-proof", text: "Run the hold fixture", mode: "followUp" },
			context,
		);
		await toolStarted.promise;
		const before = await root.entries({}, 20, undefined, context);
		const capturedRequest = await captured;
		const warmed = await replay(models, capturedRequest);
		assert.equal(warmed.stopReason, "toolUse");
		assert.deepEqual(await root.entries({}, 20, undefined, context), before);
		assert.equal(toolCalls, 1);
		assert.equal(requestHooks, 1, "use the captured messages, not another run of the hook");
		assert.match(seen[0].transcript, /Fixture context added by beforeRequest/);
		assert.match(seen[0].transcript, /hold_warm_fixture/);
		assert.equal(seen[0].cap, capturedRequest[2]?.maxTokens);
		const identity = await harness.snapshot(ProviderDoc, root.id, context);
		assert.ok(identity?.sessionId);
		assert.equal(seen[0].sessionId, identity.sessionId);
		assert.deepEqual(seen[1], { ...seen[0], cap: 1, disableContinuation: true, retries: 0 });
		toolReleased.resolve();
		await root.waitForIdle(context);
		assert.equal(toolCalls, 1);
		assert.equal(requestHooks, 2);
		assert.equal(faux.getPendingResponseCount(), 0);
	},
);

void test(
	"OpenAI body hooks affect replay fidelity and ChatGPT sign-in removes the output cap",
	{ timeout: 8000 },
	async (t) => {
		const directory = await mkdtemp(join(tmpdir(), "nest-warm-wire-"));
		t.after(() => rm(directory, { recursive: true, force: true }));
		const credentials = new InMemoryCredentialStore();
		await credentials.modify("openai", async () => ({
			type: "oauth",
			access: "fixture-oauth-access-do-not-send",
			refresh: "fixture-oauth-refresh-do-not-send",
			expires: Date.now() + 3_600_000,
			grantedScope: "chatgpt.tokens.use.direct",
		}));
		const models = createModels({ credentials });
		models.setProvider(openaiProvider());
		const { captured, instrumented } = captureRequest(models);
		const bodies = new Array<unknown>();
		t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, options: RequestInit) => {
			assert.equal(String(input), "https://api.openai.com/v1/responses");
			bodies.push(JSON.parse(String(options.body)));
			// The outbound request is the evidence. Never contact the provider or return a real answer.
			return Response.json({ error: { message: "Fixture rejection" } }, { status: 400 });
		});
		let bodyHooks = 0;
		const extension = defineExtension({
			name: "nest.warming-wire-proof",
			hooks: [
				hook(GenerationTask, {
					beforeProviderRequest: ({ payload }) => {
						// This is the provider-specific wire shape, not a guaranteed TypeScript object.
						assert.ok(payload && typeof payload === "object");
						bodyHooks++;
						return { payload: { ...payload, instructions: "Provider-only prefix from the real request" } };
					},
				}),
			],
		});
		const backend = await openBackend(directory, {
			directory,
			models: instrumented,
			agent: { cwd: directory, model: { provider: "openai", modelId: "gpt-6.1-sol" } },
			extensions: [extension],
		});
		t.after(() => backend.close());
		await backend.api.branches.admitPrompt(
			backend.root.id,
			{ requestId: "warm-wire", text: "Fixture user input", mode: "followUp" },
			context,
		);
		await backend.root.waitForIdle(context);
		const request = await captured;
		await replay(models, request);
		await credentials.modify("openai", async () => ({ type: "api_key", key: "sk-fixture-do-not-send" }));
		await replay(models, request);
		assert.equal(bodyHooks, 1);
		assert.equal(bodies.length, 3);
		assert.match(JSON.stringify(bodies[0]), /Provider-only prefix from the real request/);
		assert.doesNotMatch(JSON.stringify(bodies[1]), /Provider-only prefix from the real request/);
		assert.doesNotMatch(JSON.stringify(bodies[1]), /"max_output_tokens"/);
		assert.match(JSON.stringify(bodies[2]), /"max_output_tokens":16/);
		for (const body of bodies) {
			assert.match(JSON.stringify(body), /"store":false/);
		}
	},
);

function captureRequest(models: Models) {
	const capture = Promise.withResolvers<Parameters<Models["streamSimple"]>>();
	const instrumented = new Proxy(models, {
		get(target, property: keyof Models) {
			if (property === "streamSimple") {
				return (...args: Parameters<Models["streamSimple"]>) => {
					capture.resolve(args);
					return target.streamSimple(...args);
				};
			}
			return target[property].bind(target);
		},
	});
	return { captured: capture.promise, instrumented };
}

function replay(models: Models, [model, prepared, options]: Parameters<Models["streamSimple"]>) {
	assert.ok(options?.onPayload, "Durable passes a request-local provider hook callback");
	const { onPayload: _taskCallback, telemetry: _taskTelemetry, ...transport } = options;
	return models.completeSimple(
		model,
		prepared,
		getCacheWarmingRequestOptions(transport, AbortSignal.timeout(1000)),
	);
}
