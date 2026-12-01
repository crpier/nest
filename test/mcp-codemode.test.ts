// Verify the host clamps the actual QuickJS run deadline through the Durable tool path.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import type { CodemodeRunOptions } from "@earendil-works/pi-codemode";
import { openNest } from "../src/index.ts";

void test(
	"MCP scripts get a host deadline, cannot extend it, and may request less",
	{ timeout: 10_000 },
	async (t) => {
		const deadlines: Array<number | undefined> = [];
		const start = CodemodeSandbox.prototype.start;
		t.mock.method(
			CodemodeSandbox.prototype,
			"start",
			function (this: CodemodeSandbox, code: string, options: CodemodeRunOptions) {
				deadlines.push(options.timeoutMs);
				// Observe the configured limit, then run the real sandbox with a shorter limit in this test.
				return start.call(this, code, {
					...options,
					timeoutMs: Math.min(options.timeoutMs ?? Infinity, 250),
				});
			},
		);
		const directory = await mkdtemp(join(tmpdir(), "nest-mcp-script-timeout-"));
		t.after(() => rm(directory, { recursive: true, force: true }));
		const provider = fauxProvider();
		const models = createModels();
		models.setProvider(provider.provider);
		const nest = await openNest({
			directory,
			models,
			extensions: [],
			agent: { model: { provider: "faux", modelId: "faux-1" } },
			mcpServers: {
				local: {
					command: process.execPath,
					args: [fileURLToPath(new URL("fixtures/mcp-stdio.ts", import.meta.url))],
					tools: ["echo-value"],
				},
			},
		});
		try {
			for (const [requestId, code] of [
				["default", "while (true) {}"],
				["capped", '// @options: {"timeout_ms": 300000}\nwhile (true) {}'],
				["shorter", '// @options: {"timeout_ms": 1000}\nwhile (true) {}'],
			]) {
				provider.setResponses([
					fauxAssistantMessage([fauxToolCall("codemode", { code })], { stopReason: "toolUse" }),
					fauxAssistantMessage("Done"),
				]);
				const input = await nest.branches.submit(
					nest.root,
					{ text: `Test ${requestId} deadline`, requestId, mode: "followUp" },
					context,
				);
				assert.equal((await input.wait(context)).status, "done");
				const history = await nest.history.read(nest.root, {}, 20, undefined, context);
				const latest = history?.items
					.flatMap(({ model }) => model ?? [])
					.find((message) => message.role === "toolResult" && message.toolName === "codemode");
				assert.match(JSON.stringify(latest), /timed out/i);
			}
			assert.deepEqual(deadlines.slice(0, 2), [120_000, 120_000]);
			assert.equal(deadlines.length, 3);
			// Durable subtracts time spent recording the run before it starts QuickJS.
			const shorter = deadlines[2] ?? 0;
			assert.ok(shorter > 0 && shorter <= 1000, `Unexpected remaining script deadline: ${shorter}`);
		} finally {
			await nest.close();
		}
	},
);
