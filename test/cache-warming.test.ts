// Exercise the pinned HTTP adapters without contacting either provider.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { hasApi, InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { githubCopilotProvider } from "@earendil-works/pi-ai/providers/github-copilot";
import { openCacheWarming } from "../src/cache-warming.ts";
import { captureMessagesReplay } from "../src/cache-warming-messages.ts";
import { startDaemon } from "../src/daemon.ts";
import { git as fixtureGit } from "./fixtures/git.ts";

for (const provider of [anthropicProvider(), githubCopilotProvider()]) {
	void test(`${provider.id} replays the exact prefix with a bounded output and the original credential`, async (t) => {
		t.mock.timers.enable({ apis: ["setTimeout"] });
		const { models, model, token } = await fixture(provider);
		assert.equal(openCacheWarming(models, undefined).models, models);
		const runtime = openCacheWarming(models, { [provider.id]: { ttlSeconds: 30 } });
		t.after(() => runtime.close());
		const direct = provider.id === "anthropic";
		const bodies = new Array<object>();
		const modelCall = runtime.models.streamSimple(model, request, {
			sessionId: "fixture-session",
			async fetch(url, init) {
				assert.match(String(url), /^https:\/\/[^/]+\/v1\/messages\?beta=true$/u);
				const body: unknown = JSON.parse(String(init?.body));
				assert.ok(body && typeof body === "object");
				bodies.push(body);
				if (bodies.length === 2) {
					assert.equal(init?.redirect, "error");
					const headers = new Headers(init.headers);
					assert.equal(
						headers.get(direct ? "x-api-key" : "authorization"),
						direct ? token : `Bearer ${token}`,
					);
					if (direct) {
						return Response.json({
							model: model.id,
							usage: { output_tokens: 0, cache_read_input_tokens: 0 },
						});
					}
				}
				// Copilot can revise a provisional hit to a full miss at the end of the stream.
				return message(model.id, 2048, bodies.length === 2 ? 0 : undefined);
			},
		});
		const first = await modelCall.result();
		assert.equal(first.stopReason, "stop", first.errorMessage);
		assert.equal(first.usage.cacheRead, 2048);
		t.mock.timers.tick(20_000);
		await setImmediate();
		assert.equal(bodies.length, 2);
		if (direct) {
			const expected = { ...bodies[0], stream: undefined, max_tokens: 0 };
			delete expected.stream;
			assert.deepEqual(bodies[1], expected);
		} else {
			assert.deepEqual(bodies[1], { ...bodies[0], max_tokens: 1 });
		}
		t.mock.timers.tick(20_000);
		await setImmediate();
		assert.equal(bodies.length, 2, "a full cache miss ends warming");
	});
}

void test("a default Anthropic thread is left untouched and is not replayed", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const { models, registered: model } = await fixture(anthropicProvider());
	const runtime = openCacheWarming(models, { anthropic: { ttlSeconds: 30 } });
	t.after(() => runtime.close());
	let calls = 0;
	const result = await runtime.models
		.streamSimple(model, request, {
			sessionId: "thread",
			async fetch(_url, init) {
				calls++;
				assert.match(String(init?.body), /"thread":\{"type":"create"\}/u);
				return message(model.id, 2048);
			},
		})
		.result();
	assert.equal(result.stopReason, "stop", result.errorMessage);
	t.mock.timers.tick(30_000);
	await setImmediate();
	assert.equal(calls, 1);
});

void test("uses the shorter cache tier and rejects a late timer after a wall-only jump", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	let wall = Date.now();
	t.mock.method(Date, "now", () => wall);
	const { models, model } = await fixture(anthropicProvider());
	const runtime = openCacheWarming(models, { anthropic: { ttlSeconds: 600 } });
	t.after(() => runtime.close());
	let calls = 0;
	let read = 2048;
	const options = {
		sessionId: "wall-clock",
		async fetch(_url: RequestInfo | URL, init?: RequestInit) {
			calls++;
			if (init?.redirect === "error") {
				return Response.json({ model: model.id, usage: { output_tokens: 0, cache_read_input_tokens: read } });
			}
			return message(model.id, 2048);
		},
	};
	await runtime.models.streamSimple(model, request, options).result();
	wall += 270_000;
	t.mock.timers.tick(270_000);
	await setImmediate();
	assert.equal(calls, 2, "300-second wire tier caps the configured 600 seconds");
	read = 0;
	wall += 270_000;
	t.mock.timers.tick(270_000);
	await setImmediate();
	assert.equal(calls, 3, "a confirmed hit permits another keepalive");
	await runtime.models.streamSimple(model, request, options).result();
	wall += 301_000;
	t.mock.timers.tick(270_000);
	await setImmediate();
	assert.equal(calls, 4, "a host suspend cannot extend the deadline");
});

void test("a wall-clock rollback cannot extend the Copilot credential lifetime", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	let wall = Date.now();
	let monotonic = 0;
	t.mock.method(Date, "now", () => wall);
	t.mock.method(performance, "now", () => monotonic);
	const { models, model } = await fixture(githubCopilotProvider());
	const runtime = openCacheWarming(models, { "github-copilot": { ttlSeconds: 30 } });
	t.after(() => runtime.close());
	let calls = 0;
	const result = await runtime.models
		.streamSimple(model, request, {
			sessionId: "copilot-expiry",
			apiKey: copilotToken(25),
			async fetch() {
				calls++;
				return message(model.id, 2048);
			},
		})
		.result();
	assert.equal(result.stopReason, "stop", result.errorMessage);
	wall -= 60_000;
	monotonic += 20_000;
	t.mock.timers.tick(20_000);
	await setImmediate();
	assert.equal(calls, 1, "the bearer has less than the 10-second request timeout remaining");
});

void test("a foreground transport keeps its wrapper identity across requests", async (t) => {
	const { models, model } = await fixture(anthropicProvider());
	const stream = models.streamSimple.bind(models);
	const observed = new Set<typeof globalThis.fetch>();
	t.mock.method(models, "streamSimple", (...args: Parameters<typeof stream>) => {
		const fetch = args[2]?.fetch;
		assert.ok(fetch);
		observed.add(fetch);
		return stream(...args);
	});
	const runtime = openCacheWarming(models, { anthropic: { ttlSeconds: 30 } });
	t.after(() => runtime.close());
	const fetch = async () => message(model.id, 0);
	await runtime.models.streamSimple(model, request, { sessionId: "first", fetch }).result();
	await runtime.models.streamSimple(model, request, { sessionId: "second", fetch }).result();
	assert.equal(observed.size, 1);
	await runtime.models
		.streamSimple(model, request, { sessionId: "third", fetch: async () => message(model.id, 0) })
		.result();
	assert.equal(observed.size, 2);
});

void test("a new foreground call supersedes an in-flight refresh; close clears the next timer", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const { models, model } = await fixture(anthropicProvider());
	const runtime = openCacheWarming(models, { anthropic: { ttlSeconds: 30 } });
	t.after(() => runtime.close());
	const warming = Promise.withResolvers<void>();
	let cancelled = false;
	let calls = 0;
	const options = {
		sessionId: "superseded",
		async fetch(_url: RequestInfo | URL, init?: RequestInit) {
			calls++;
			if (init?.redirect === "error") {
				const signal = init.signal;
				assert.ok(signal);
				return new Promise<Response>((_resolve, reject) => {
					signal.addEventListener(
						"abort",
						() => {
							cancelled = true;
							reject(new Error("Aborted fixture"));
						},
						{ once: true },
					);
					warming.resolve();
				});
			}
			return message(model.id, 2048);
		},
	};
	await runtime.models.streamSimple(model, request, options).result();
	t.mock.timers.tick(20_000);
	await Promise.race([warming.promise, setImmediate().then(() => assert.fail("Missing warming request"))]);
	await runtime.models.streamSimple(model, request, options).result();
	assert.equal(cancelled, true);
	await runtime.close();
	t.mock.timers.tick(20_000);
	await setImmediate();
	assert.equal(calls, 3);
});

void test("fails closed on an unsupported endpoint, auth, payload, tool or model", () => {
	const url = "https://api.enterprise.githubcopilot.com/v1/messages?beta=true";
	const model = "claude-opus-5.5";
	const payload = {
		model,
		stream: true,
		max_tokens: 4096,
		messages: [{ role: "user", content: "fixture" }],
		cache_control: { type: "ephemeral" },
	};
	const headers = { authorization: `Bearer ${copilotToken()}` };
	const init = { method: "POST", headers, body: JSON.stringify(payload) };
	assert.ok(captureMessagesReplay("github-copilot", model, url, init));
	const withAttachment = (attachment: unknown) => ({
		...init,
		body: JSON.stringify({ ...payload, messages: [{ role: "user", content: [attachment] }] }),
	});
	const pdf = { type: "document", source: { type: "url", url: "https://example.invalid/fixture.pdf" } };
	const image = { type: "image", source: { type: "base64", media_type: "image/png", data: "fixture" } };
	assert.equal(captureMessagesReplay("github-copilot", model, url, withAttachment(pdf)), undefined);
	assert.equal(
		captureMessagesReplay(
			"github-copilot",
			model,
			url,
			withAttachment({ type: "tool_result", content: [pdf] }),
		),
		undefined,
	);
	assert.ok(
		captureMessagesReplay(
			"github-copilot",
			model,
			url,
			withAttachment({ type: "tool_result", content: [image] }),
		),
	);
	assert.equal(
		captureMessagesReplay("github-copilot", model, "https://example.invalid/v1/messages", init),
		undefined,
	);
	for (const auth of [
		{ ...headers, "x-api-key": "fixture" },
		{ authorization: "Bearer not-exchanged" },
		{ authorization: "Bearer tid=fixture;exp=1" },
	]) {
		assert.equal(captureMessagesReplay("github-copilot", model, url, { ...init, headers: auth }), undefined);
	}
	for (const fields of [
		{ model: "other" },
		{ thread: { type: "create" } },
		{ routing: "unknown" },
		{ fallbacks: [] },
		{ tools: [{ name: "hosted", type: "web_search" }] },
		{ thinking: { type: "enabled", budget_tokens: 1024 } },
		{ cache_control: { type: "ephemeral", ttl: "unknown" } },
	]) {
		assert.equal(
			captureMessagesReplay("github-copilot", model, url, {
				...init,
				body: JSON.stringify({ ...payload, ...fields }),
			}),
			undefined,
		);
	}
});

void test(
	"daemon shutdown stops warming before the last admitted handler drains",
	{ timeout: 8000 },
	async (t) => {
		t.mock.timers.enable({ apis: ["setTimeout"] });
		const directory = await mkdtemp(join(tmpdir(), "nest-cache-"));
		const { models, model } = await fixture(githubCopilotProvider());
		const seen = Promise.withResolvers<void>();
		let requests = 0;
		t.mock.method(globalThis, "fetch", async (url: RequestInfo | URL) => {
			assert.equal(String(url), "https://api.individual.githubcopilot.com/v1/messages?beta=true");
			requests++;
			seen.resolve();
			return message(model.id, 2048);
		});
		const daemon = await startDaemon({
			directory,
			models,
			agent: { cwd: directory, model: { provider: model.provider, modelId: model.id } },
			extensions: [],
			cacheWarming: { "github-copilot": { ttlSeconds: 30 } },
		});
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		t.after(async () => {
			release.resolve();
			await daemon.close();
			await rm(directory, { recursive: true, force: true });
		});
		await daemon.branches.admitPrompt(
			daemon.root,
			{ requestId: "warm-before-close", text: "Fixture", mode: "followUp" },
			context,
		);
		await seen.promise;
		const checkout = join(directory, "project");
		await mkdir(checkout);
		await fixtureGit(checkout, "init", "--quiet");
		const createSession = daemon.projects.createSession.bind(daemon.projects);
		t.mock.method(daemon.projects, "createSession", async (...args: Parameters<typeof createSession>) => {
			started.resolve();
			await release.promise;
			return createSession(...args);
		});
		const client = httpRequest({
			socketPath: daemon.socket,
			method: "POST",
			path: `/project/chats?${new URLSearchParams({ checkout })}`,
			headers: { "content-type": "application/json" },
		});
		client.on("error", () => undefined);
		client.end("{}");
		await started.promise;
		let closed = false;
		const closing = daemon.close().then(() => {
			closed = true;
		});
		t.mock.timers.tick(20_000);
		await setImmediate();
		assert.equal(closed, false, "daemon still waits for the handler");
		assert.equal(requests, 1, "no keepalive while shutdown waits for the handler");
		release.resolve();
		await closing;
	},
);

const request = {
	systemPrompt: "A stable fixture prefix",
	messages: [{ role: "user" as const, content: "Fixture prompt", timestamp: 1 }],
};

function copilotToken(validSeconds = 3600) {
	return `tid=fixture;exp=${Math.floor(Date.now() / 1000) + validSeconds};proxy-ep=proxy.individual.githubcopilot.com`;
}

async function fixture(
	provider: ReturnType<typeof anthropicProvider> | ReturnType<typeof githubCopilotProvider>,
) {
	const credentials = new InMemoryCredentialStore();
	const token = provider.id === "github-copilot" ? copilotToken() : "fixture-not-a-credential";
	await credentials.modify(provider.id, async () => ({ type: "api_key", key: token }));
	const models = createModels({ credentials });
	models.setProvider(provider);
	const registered =
		models.getModel(provider.id, "claude-opus-5.5") ?? models.getModel(provider.id, "claude-opus-5-5");
	assert.ok(registered && hasApi(registered, "anthropic-messages"));
	return {
		models,
		registered,
		model: { ...registered, compat: { ...registered.compat, supportsMessageThreads: false } },
		token,
	};
}

function message(model: string, cacheRead: number, finalCacheRead?: number): Response {
	const events = [
		{
			type: "message_start",
			message: {
				id: "fixture-response",
				model,
				usage: { input_tokens: 10, output_tokens: 0, cache_read_input_tokens: cacheRead },
			},
		},
		{
			type: "message_delta",
			delta: { stop_reason: "end_turn" },
			usage: { output_tokens: 0, cache_read_input_tokens: finalCacheRead },
		},
		{ type: "message_stop" },
	];
	return new Response(
		events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
		{
			headers: { "content-type": "text/event-stream" },
		},
	);
}
