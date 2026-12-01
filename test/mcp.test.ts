// Verify MCP through both real transports and the Durable tool pipeline.
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { readDaemonConfig } from "../src/daemon-config.ts";
import { openNest } from "../src/index.ts";
import { validateMcpServers } from "../src/mcp-config.ts";

void test("operator config accepts Pi-style command and URL entries but rejects ambiguous or unsafe declarations", async () => {
	const directory = await mkdtemp(join(tmpdir(), "nest-mcp-config-"));
	try {
		const path = join(directory, "config.json");
		const mcpServers = {
			local: { command: process.execPath },
			docs: { url: "https://example.com/mcp", bearerTokenEnv: "DOCS_TOKEN" },
		};
		await writeFile(path, JSON.stringify({ mcpServers }));
		assert.deepEqual((await readDaemonConfig(path)).mcpServers, mcpServers);
		for (const server of [
			{ command: "npx" },
			{ url: "https://example.com/mcp", command: process.execPath },
			{ url: "http://example.com/mcp" },
			{ url: "https://person:secret@example.com/mcp" },
			{ url: "https://example.com/mcp?token=secret" },
			{
				url: "https://example.com/mcp",
				oauth: { issuer: "https://id.example.com" },
				bearerTokenEnv: "DOCS_TOKEN",
			},
			{ url: "https://example.com/mcp", oauth: { issuer: "http://id.example.com" } },
		]) {
			assert.throws(() => validateMcpServers({ example: server }), /Nest MCP/);
		}
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

void test(
	"codemode discovers allowlisted MCP tools while an explicit direct override remains callable",
	{ timeout: 20_000 },
	async (t) => {
		const directory = await mkdtemp(join(tmpdir(), "nest-mcp-"));
		t.after(() => rm(directory, { recursive: true, force: true }));
		const tokenEnv = "NEST_MCP_FIXTURE_TOKEN";
		const before = process.env[tokenEnv];
		process.env[tokenEnv] = "fixture-token";
		t.after(() => {
			if (before === undefined) {
				delete process.env[tokenEnv];
			} else {
				process.env[tokenEnv] = before;
			}
		});
		const server = new Server({ name: "http-fixture", version: "1" }, { capabilities: { tools: {} } });
		const transport = new StreamableHTTPServerTransport({
			enableJsonResponse: true,
			sessionIdGenerator: () => "fixture-session",
		});
		server.setRequestHandler(ListToolsRequestSchema, () => ({
			tools: [{ name: "echo", inputSchema: { type: "object" } }],
		}));
		let calls = 0;
		server.setRequestHandler(CallToolRequestSchema, ({ params }) => {
			calls++;
			const value = params.arguments?.value;
			if (value === "long-text") {
				return { content: [{ type: "text", text: "x".repeat(40_000) }] };
			}
			if (value === "long-json") {
				return {
					content: [{ type: "text", text: "short" }],
					structuredContent: { data: "x".repeat(40_000) },
				};
			}
			return {
				content: [{ type: "text", text: `HTTP received ${value}` }],
				structuredContent: { source: "remote", value },
				isError: value === "server error",
			};
		});
		await server.connect(transport);
		let redirects = 0;
		const http = createServer((req, res) => {
			if (req.url === "/redirect") {
				res.writeHead(307, { Location: "/trap" }).end();
			} else if (req.url === "/trap") {
				redirects++;
				res.writeHead(401).end();
			} else if (req.headers.authorization !== "Bearer fixture-token") {
				res.writeHead(401).end("do not echo this response");
			} else {
				void transport.handleRequest(req, res);
			}
		});
		await new Promise<void>((resolve) => {
			http.listen(0, "127.0.0.1", resolve);
		});
		t.after(async () => {
			await server.close();
			http.closeAllConnections();
			await new Promise<void>((resolve) => {
				http.close(() => resolve());
			});
		});
		const address = http.address();
		assert.ok(address && typeof address !== "string");
		const base = `http://127.0.0.1:${address.port}`;
		const provider = fauxProvider();
		const models = createModels();
		models.setProvider(provider.provider);
		const nest = await openNest({
			directory,
			models,
			agent: { model: { provider: "faux", modelId: "faux-1" } },
			extensions: [],
			mcpServers: {
				"local-docs": {
					command: process.execPath,
					args: [fileURLToPath(new URL("fixtures/mcp-stdio.ts", import.meta.url))],
					env: { NEST_MCP_FIXTURE: "operator value" },
					description: "Local documents for testing",
					tools: ["echo-value"],
				},
				remote: { url: `${base}/mcp`, bearerTokenEnv: tokenEnv, toolExposure: { echo: "direct" } },
				redirect: { url: `${base}/redirect`, bearerTokenEnv: tokenEnv },
				disabled: { url: `${base}/trap`, enabled: false },
			},
		});
		try {
			assert.deepEqual(nest.mcpUnavailable, ["redirect"]);
			provider.setResponses([
				fauxAssistantMessage(
					[
						fauxToolCall("codemode", {
							code: `
const names = await describeNamespace("mcp__local_docs");
const matches = await searchTools("echo value", { namespace: "mcp__local_docs" });
if (names.description !== "Local documents for testing" || matches.length !== 1 || names.tools[0] !== matches[0].name) throw Error("bad discovery");
if (!(await describeTool(matches[0].name)).includes("text")) throw Error("missing parameters");
if ("bash" in tools || "mcp__local_docs__hidden" in tools || "codemode" in tools || typeof fetch !== "undefined") throw Error("unexpected capability");
const found = await tools[matches[0].name]({ text: "local value" });
const remote = await tools.mcp__remote__echo({ value: "server error" });
const longText = await tools.mcp__remote__echo({ value: "long-text" });
const longJson = await tools.mcp__remote__echo({ value: "long-json" });
if (found.truncated || found.structuredContentOmitted || remote.truncated || remote.structuredContentOmitted) throw Error("unexpected result loss");
if (!longText.truncated || longText.structuredContentOmitted || longText.content[0].text.length > 32768) throw Error("missing text truncation");
if (longJson.truncated || !longJson.structuredContentOmitted || "structuredContent" in longJson || longJson.content[0].text.trim() !== "short") throw Error("missing JSON omission");
return { local: found.content[0].text.trim(), error: remote.isError, remote: remote.structuredContent };
`,
						}),
						fauxToolCall("mcp__local_docs__echo_value", { text: "denied direct value" }),
						fauxToolCall("mcp__remote__echo", { value: "remote value" }),
						fauxToolCall("mcp__local_docs__hidden", { text: "not allowed" }),
					],
					{ stopReason: "toolUse" },
				),
				fauxAssistantMessage("Done"),
			]);
			const input = await nest.branches.submit(
				nest.root,
				{ text: "Call the configured tools", requestId: "call", mode: "followUp" },
				context,
			);
			assert.equal((await input.wait(context)).status, "done");
			const entries = (await nest.history.read(nest.root, {}, 30, undefined, context))?.items;
			const prompt = entries
				?.flatMap(({ model }) => model ?? [])
				.find((message) => message.role === "system" && message.sections?.mcp_servers);
			assert.equal(prompt?.role, "system");
			assert.match(prompt?.sections?.mcp_servers ?? "", /mcp__local_docs: Local documents for testing/);
			assert.doesNotMatch(prompt?.sections?.mcp_servers ?? "", /mcp__local_docs__echo_value/);
			const declarations = entries
				?.flatMap(
					(entry) =>
						entry.model?.flatMap((message) =>
							message.role === "system" ? (message.toolsAdded ?? []) : [],
						) ?? [],
				)
				.map(({ name }) => name);
			assert.ok(declarations?.includes("codemode"));
			assert.ok(declarations?.includes("mcp__remote__echo"));
			assert.equal(declarations?.includes("mcp__local_docs__echo_value"), false);
			const transcript = JSON.stringify(entries);
			assert.match(transcript, /echo-value: local value; operator value/);
			assert.match(transcript, /HTTP received remote value/);
			assert.match(transcript, /\\"error\\":true/);
			assert.match(transcript, /\\"source\\":\\"remote\\"/);
			assert.doesNotMatch(
				transcript,
				/echo-value: denied direct value|hidden: not allowed|fixture-token|do not echo this response/,
			);
			assert.equal(calls, 4);
			assert.equal(redirects, 0);
		} finally {
			await nest.close();
		}
	},
);
