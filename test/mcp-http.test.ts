// Verify HTTP budgets and shutdown using a deliberately misbehaving loopback MCP server.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { text } from "node:stream/consumers";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { JsonObject } from "@earendil-works/pi-durable";
import { JSONRPCMessageSchema } from "@modelcontextprotocol/sdk/types.js";
import { openNest } from "../src/index.ts";
import type { McpServers } from "../src/mcp-config.ts";

void test(
	"a stalled initialized notification and oversized discovery bodies do not block other servers",
	{ timeout: 12_000 },
	async (t) => {
		const { base, closed, requests } = await fixture(t);
		const start = performance.now();
		const { nest, call } = await installation(t, {
			stall: { url: `${base}/stall` },
			slowlist: { url: `${base}/slowlist` },
			large: { url: `${base}/large` },
			largeerr: { url: `${base}/largeerr` },
			good: { url: `${base}/good`, timeout: 1 },
		});
		assert.deepEqual(nest.mcpUnavailable, ["stall", "slowlist", "large", "largeerr"]);
		assert.ok(performance.now() - start < 7500, "discovery completes near the five-second budget");
		const [, largeClosed, errorClosed] = await Promise.all([
			closed.stall.promise,
			closed.large.promise,
			closed.largeerr.promise,
			closed.slowlist.promise,
		]);
		assert.ok(
			Math.max(largeClosed, errorClosed) - start < 3000,
			"oversized discovery responses close before the deadline",
		);
		assert.match(await call("good"), /HTTP result/);
		await delay(1200);
		assert.equal(
			requests.get("POST /good notifications/cancelled"),
			undefined,
			"completed requests never send cancellation",
		);
	},
);

void test(
	"tool timeout closes HTTP bodies and does not retry; a dropped SSE stream does not reconnect",
	{ timeout: 10_000 },
	async (t) => {
		const { base, closed, requests } = await fixture(t);
		const { nest, call } = await installation(t, {
			hung: { url: `${base}/hung`, timeout: 1 },
			stream: { url: `${base}/stream`, timeout: 3 },
			good: { url: `${base}/good` },
		});
		assert.match(await call("hung"), /MCP call to hung failed or was interrupted; it was not retried/);
		await closed.hung.promise;
		const streamStarted = performance.now();
		assert.match(await call("stream"), /MCP call to stream failed or was interrupted; it was not retried/);
		assert.ok(
			(await closed.stream.promise) - streamStarted < 2000,
			"oversized SSE closes before the call deadline",
		);
		assert.match(await call("good"), /HTTP result/);
		await nest.close();
		await delay(120);
		assert.equal(requests.get("POST /hung tools/call"), 1);
		assert.equal(requests.get("POST /stream tools/call"), 1);
		assert.equal(requests.get("GET /stream"), 1);
	},
);

void test(
	"a crash does not resend an in-flight nested MCP call or continue its script",
	{ timeout: 12_000 },
	async (t) => {
		const { base, hungStarted, closed, requests } = await fixture(t);
		const directory = await mkdtemp(join(tmpdir(), "nest-mcp-crash-"));
		const url = `${base}/hung`;
		const child = spawn(
			process.execPath,
			[fileURLToPath(new URL("fixtures/mcp-codemode-crash.ts", import.meta.url)), directory, url],
			{ stdio: "ignore" },
		);
		const exited = once(child, "exit");
		try {
			await Promise.race([
				hungStarted.promise,
				exited.then(() => {
					throw new Error("Crash fixture did not reach tools/call");
				}),
			]);
			assert.equal(child.kill("SIGKILL"), true);
			assert.deepEqual(await exited, [null, "SIGKILL"]);
			await closed.hung.promise;

			const provider = fauxProvider();
			const models = createModels();
			models.setProvider(provider.provider);
			provider.setResponses([fauxAssistantMessage("Recovered"), fauxAssistantMessage("Checked")]);
			const nest = await openNest({
				directory,
				models,
				mcpServers: { hung: { url } },
				extensions: [],
				agent: { model: { provider: "faux", modelId: "faux-1" } },
			});
			try {
				const input = await nest.branches.submit(
					nest.root,
					{ text: "Check recovery", requestId: "check", mode: "followUp" },
					context,
				);
				assert.equal((await input.wait(context)).status, "done");
				const history = (await nest.history.read(nest.root, {}, 30, undefined, context))?.items;
				const script = history
					?.flatMap(({ model }) => model ?? [])
					.find((message) => message.role === "toolResult" && message.toolName === "codemode");
				assert.match(JSON.stringify(script), /interrupted/i);
				assert.equal(requests.get("POST /hung tools/call"), 1);
			} finally {
				await nest.close();
			}
		} finally {
			child.kill("SIGKILL");
			await exited;
			await rm(directory, { recursive: true, force: true });
		}
	},
);

async function installation(t: TestContext, mcpServers: McpServers) {
	const directory = await mkdtemp(join(tmpdir(), "nest-mcp-http-"));
	const provider = fauxProvider();
	const models = createModels();
	models.setProvider(provider.provider);
	const nest = await openNest({
		directory,
		models,
		mcpServers: Object.fromEntries(
			Object.entries(mcpServers).map(([name, server]) => [name, { ...server, exposure: "direct" }]),
		),
		extensions: [],
		agent: { model: { provider: "faux", modelId: "faux-1" } },
	}).catch(async (error: unknown) => {
		await rm(directory, { recursive: true, force: true });
		throw error;
	});
	t.after(async () => {
		await nest.close();
		await rm(directory, { recursive: true, force: true });
	});
	return {
		nest,
		async call(name: string) {
			provider.setResponses([
				fauxAssistantMessage([fauxToolCall(`mcp__${name}__echo`, {})], { stopReason: "toolUse" }),
				fauxAssistantMessage("Done"),
			]);
			const input = await nest.branches.submit(
				nest.root,
				{ text: `Call ${name}`, requestId: name, mode: "followUp" },
				context,
			);
			assert.equal((await input.wait(context)).status, "done");
			return JSON.stringify((await nest.history.read(nest.root, {}, 8, undefined, context))?.items);
		},
	};
}

async function fixture(t: TestContext) {
	const requests = new Map<string, number>();
	const hungStarted = Promise.withResolvers<void>();
	const closed = {
		stall: Promise.withResolvers<void>(),
		slowlist: Promise.withResolvers<void>(),
		large: Promise.withResolvers<number>(),
		largeerr: Promise.withResolvers<number>(),
		hung: Promise.withResolvers<void>(),
		stream: Promise.withResolvers<number>(),
	};
	const server = createServer((req, res) => {
		void handle(req, res);
	});
	async function handle(req: IncomingMessage, res: ServerResponse) {
		try {
			const path = req.url;
			if (req.method === "GET") {
				const key = `GET ${path}`;
				requests.set(key, (requests.get(key) ?? 0) + 1);
				if (path === "/stream") {
					res.writeHead(200, { "Content-Type": "text/event-stream" }).end("retry: 30\nid: fixture\n\n");
				} else {
					res.writeHead(405).end();
				}
				return;
			}
			const request = JSONRPCMessageSchema.parse(JSON.parse(await text(req)));
			if (!("method" in request)) {
				res.writeHead(400).end();
				return;
			}
			const key = `POST ${path} ${request.method}`;
			requests.set(key, (requests.get(key) ?? 0) + 1);
			if (request.method === "notifications/initialized" && path === "/stall") {
				res.once("close", closed.stall.resolve);
				return;
			}
			if (!("id" in request)) {
				res.writeHead(202).end();
				return;
			}
			const reply = (result: JsonObject) => {
				res
					.writeHead(200, { "Content-Type": "application/json" })
					.end(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }));
			};
			switch (request.method) {
				case "initialize":
					if (path === "/slowlist") {
						await delay(3200);
					}
					reply({
						protocolVersion: "2025-11-25",
						capabilities: { tools: {} },
						serverInfo: { name: "fixture", version: "1" },
					});
					break;
				case "tools/list":
					if (path === "/slowlist") {
						res.once("close", closed.slowlist.resolve);
					} else if (path === "/large") {
						oversized(res, 200, "application/json", "{", closed.large.resolve);
					} else if (path === "/largeerr") {
						oversized(res, 503, "text/plain", "", closed.largeerr.resolve);
					} else {
						reply({ tools: [{ name: "echo", inputSchema: { type: "object" } }] });
					}
					break;
				case "tools/call":
					if (path === "/hung") {
						res.once("close", closed.hung.resolve);
						res.writeHead(200, { "Content-Type": "application/json" }).write("{");
						hungStarted.resolve();
					} else if (path === "/stream") {
						oversized(res, 200, "text/event-stream", "data: ", closed.stream.resolve);
					} else {
						reply({ content: [{ type: "text", text: "HTTP result" }] });
					}
					break;
				default:
					res.writeHead(400).end();
			}
		} catch {
			res.destroy();
		}
	}
	await new Promise<void>((resolve) => {
		server.listen(0, "127.0.0.1", resolve);
	});
	t.after(async () => {
		server.closeAllConnections();
		await new Promise<void>((resolve) => {
			server.close(() => resolve());
		});
	});
	const address = server.address();
	assert.ok(address && typeof address !== "string");
	return { base: `http://127.0.0.1:${address.port}`, closed, requests, hungStarted };
}

function oversized(
	res: ServerResponse,
	status: number,
	type: string,
	start: string,
	closed: (time: number) => void,
) {
	res.once("close", () => closed(performance.now()));
	// Leave the response open so merely giving up on the SDK result cannot pass this test.
	res.writeHead(status, { "Content-Type": type }).write(start + "x".repeat(3 * 1024 * 1024));
}
