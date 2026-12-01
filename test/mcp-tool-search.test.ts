// Prove Durable loads only deferred tools and keeps the declaration on the same branch.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { openNest } from "../src/index.ts";
import type { NestOptions } from "../src/index.ts";

void test(
	"tool_search loads deferred MCP tools for the next request without opening codemode-only tools",
	{ timeout: 10_000 },
	async (t) => {
		const directory = await mkdtemp(join(tmpdir(), "nest-mcp-tool-search-"));
		t.after(() => rm(directory, { recursive: true, force: true }));
		const models = createModels();
		const provider = fauxProvider();
		models.setProvider(provider.provider);
		const options: NestOptions = {
			directory,
			models,
			agent: { model: { provider: "faux", modelId: "faux-1" } },
			extensions: [],
			mcpServers: {
				fixture: {
					command: process.execPath,
					args: [fileURLToPath(new URL("fixtures/mcp-stdio.ts", import.meta.url))],
					env: { NEST_MCP_FIXTURE: "tool search" },
					exposure: "deferred",
					tools: ["echo-value", "hidden"],
					toolExposure: { hidden: "codemode" },
				},
			},
		};
		const echo = "mcp__fixture__echo_value";
		const hidden = "mcp__fixture__hidden";
		const nest = await openNest(options);
		try {
			provider.setResponses([
				(request) => {
					const prompt = JSON.stringify(request.messages);
					assert.match(prompt, /"name":"tool_search"/);
					assert.doesNotMatch(prompt, new RegExp(`"name":"(${echo}|${hidden})"`));
					return fauxAssistantMessage([fauxToolCall("tool_search", { query: "hidden" })], {
						stopReason: "toolUse",
					});
				},
				(request) => {
					assert.match(JSON.stringify(request.messages), /No matching tools found/);
					return fauxAssistantMessage([fauxToolCall("tool_search", { query: "echo value" })], {
						stopReason: "toolUse",
					});
				},
				(request) => {
					const prompt = JSON.stringify(request.messages);
					assert.match(prompt, new RegExp(`"name":"${echo}"`));
					assert.doesNotMatch(prompt, new RegExp(`"name":"${hidden}"`));
					return fauxAssistantMessage([fauxToolCall(echo, { text: "after discovery" })], {
						stopReason: "toolUse",
					});
				},
				fauxAssistantMessage("Done"),
			]);
			const input = await nest.branches.submit(
				nest.root,
				{ text: "Find and use the echo tool", requestId: "discover", mode: "followUp" },
				context,
			);
			assert.equal((await input.wait(context)).status, "done");
			assert.match(
				JSON.stringify((await nest.history.read(nest.root, {}, 30, undefined, context))?.items),
				/echo-value: after discovery; tool search/,
			);
		} finally {
			await nest.close();
		}
		const reopened = await openNest(options);
		try {
			provider.setResponses([
				fauxAssistantMessage([fauxToolCall(echo, { text: "after restart" })], { stopReason: "toolUse" }),
				fauxAssistantMessage("Done"),
			]);
			const input = await reopened.branches.submit(
				reopened.root,
				{ text: "Use the already discovered tool", requestId: "reopen", mode: "followUp" },
				context,
			);
			assert.equal((await input.wait(context)).status, "done");
			assert.match(
				JSON.stringify((await reopened.history.read(reopened.root, {}, 30, undefined, context))?.items),
				/echo-value: after restart; tool search/,
			);
		} finally {
			await reopened.close();
		}
		const allowed = options.mcpServers?.fixture;
		assert.ok(allowed);
		const restricted = await openNest({
			...options,
			mcpServers: { fixture: { ...allowed, tools: ["hidden"] } },
		});
		try {
			provider.setResponses([
				fauxAssistantMessage([fauxToolCall(echo, { text: "after removal" })], { stopReason: "toolUse" }),
				fauxAssistantMessage("Done"),
			]);
			const input = await restricted.branches.submit(
				restricted.root,
				{ text: "Try the removed tool", requestId: "removed", mode: "followUp" },
				context,
			);
			assert.equal((await input.wait(context)).status, "done");
			const history = JSON.stringify(
				(await restricted.history.read(restricted.root, {}, 30, undefined, context))?.items,
			);
			assert.match(history, /after removal/);
			assert.doesNotMatch(history, /echo-value: after removal/);
		} finally {
			await restricted.close();
		}
	},
);
