// Run the socket daemon with deterministic provider scripts and controlled crash/abort points.
import assert from "node:assert/strict";
import { appendFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { awaitWithContext } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { FauxResponseFactory, FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import type { ToolRegistration } from "@earendil-works/pi-durable";
import { obj } from "@earendil-works/pi-schema";
import { startDaemon } from "../../src/daemon.ts";

const [, , directory, mode = "demo"] = process.argv;
assert.ok(directory, "Usage: node test/fixtures/offline-daemon.ts STATE_DIRECTORY");
const release = Promise.withResolvers<void>();
process.on("message", (message: unknown) => {
	if (message === "release") {
		release.resolve();
	}
});

const model = fauxProvider();
const toolCall = fauxAssistantMessage([fauxToolCall("record", {})], { stopReason: "toolUse" });
const answer = fauxAssistantMessage("Recorded once.");
const startBash = String.raw`printf "%s\n" "$BASHPID" >> bash-launches; `;
const finishBash = String.raw`printf "finished pid=%s\n" "$BASHPID"`;
const slowBash =
	startBash + "while [[ -e bash-keepalive && ! -e bash-release ]]; do sleep 0.02; done; " + finishBash;
function bashCall(command: string) {
	return fauxAssistantMessage([fauxToolCall("bash", { command })], { stopReason: "toolUse" });
}
const readResult: FauxResponseFactory = async (request) => {
	const last = request.messages.at(-1);
	assert.equal(last?.role, "toolResult");
	assert.deepEqual(last.content, [{ type: "text", text: "Recorded." }]);
	if (mode === "crash") {
		// The next model request sees the committed result. Do not let it produce an answer before SIGKILL.
		process.send?.("result-in-context");
		await release.promise;
	}
	return answer;
};

const bashFollowUp: FauxResponseFactory = (request) => {
	const last = request.messages.at(-1);
	assert.equal(last?.role, "user");
	assert.ok(typeof last.content === "string");
	assert.match(last.content, /^\[Bash job \d+\] Bash exited with code 0\.\nfinished pid=\d+/);
	return fauxAssistantMessage("Bash follow-up received.");
};

function responses(): Array<FauxResponseStep> {
	switch (mode) {
		case "bash-fast":
			return [
				bashCall(startBash + finishBash),
				(request) => {
					const result = request.messages.at(-1);
					assert.equal(result?.role, "toolResult");
					assert.equal(result.isError, false);
					assert.match(JSON.stringify(result.content), /finished pid=\d+/);
					return fauxAssistantMessage("Bash returned in the foreground.");
				},
			];
		case "bash-stop":
		case "bash-handoff":
			return [bashCall(slowBash), bashFollowUp];
		case "bash-busy":
			return [
				bashCall(slowBash),
				(request) => {
					const last = request.messages.at(-1);
					assert.equal(last?.role, "toolResult");
					assert.match(JSON.stringify(last.content), /Bash job \d+ is running/);
					return fauxAssistantMessage([fauxToolCall("hold", {})], { stopReason: "toolUse" });
				},
				(request) => {
					assert.equal(request.messages.at(-1)?.role, "toolResult");
					assert.equal(
						request.messages.findLast((message) => message.role === "user")?.content,
						"Record one effect.",
					);
					return fauxAssistantMessage("Original turn finished.");
				},
				bashFollowUp,
			];
		case "bash-recover":
			return [
				(request) => {
					const last = request.messages.at(-1);
					assert.equal(last?.role, "user");
					assert.match(JSON.stringify(last.content), /interrupted by a daemon restart/);
					return fauxAssistantMessage("Interrupted Bash follow-up received.");
				},
			];
		case "recover":
			return [readResult];
		case "recover-ambiguous":
			return [
				(request) => {
					const last = request.messages.at(-1);
					assert.equal(last?.role, "toolResult");
					assert.equal(last.isError, true);
					assert.match(JSON.stringify(last.content), /interrupted.*may have partially run/);
					return fauxAssistantMessage("The tool may have run. Inspect the file before retrying.");
				},
			];
		case "projects":
			return [toolCall, readResult, toolCall, readResult];
		case "long":
			return [...Array.from({ length: 65 }, () => toolCall), readResult];
		case "round":
			return [
				fauxAssistantMessage([fauxToolCall("hold", {}), fauxToolCall("record", {})], {
					stopReason: "toolUse",
				}),
				(request) => {
					assert.equal(request.messages.at(-1)?.role, "user");
					assert.equal(request.messages.at(-1)?.content, "Change direction.");
					assert.equal(request.messages.filter((message) => message.role === "toolResult").length, 2);
					return fauxAssistantMessage("Steering applied after both tool results.");
				},
			];
		default:
			return [toolCall, readResult];
	}
}

model.setResponses(responses());
const models = createModels();
models.setProvider(model.provider);
let calls = 0;
const record = defineTool({
	name: "record",
	description: "Append a marker to the offline fixture's effect log.",
	parameters: obj({}),
	replay: "unsafe",
	execute: async (_args, api, context) => {
		calls += 1;
		if (mode === "detach" || (mode === "long" && calls === 1)) {
			process.send?.("tool-started");
			await awaitWithContext(release.promise, context);
		}
		const cwd = mode === "projects" ? (await api.agent(context)).cwd : directory;
		assert.ok(cwd);
		await appendFile(join(cwd, "effects.log"), "recorded\n", { mode: 0o600 });
		if (mode === "ambiguous") {
			process.send?.("effect-written");
			await awaitWithContext(release.promise, context);
		}
		return { output: [{ type: "text", text: "Recorded." }] };
	},
});
const hold = defineTool({
	name: "hold",
	description: "Wait at a fixture-controlled barrier at the start of a sequential tool round.",
	parameters: obj({}),
	executionMode: "sequential",
	execute: async (_args, _api, context) => {
		process.send?.("tool-started");
		await awaitWithContext(release.promise, context);
		return { output: [{ type: "text", text: "Released." }] };
	},
});

const bashBarrier = defineExtension({
	name: "bash-fixture-barrier",
	wraps: [
		{
			tool: "bash",
			wrap: (tool: ToolRegistration): ToolRegistration => ({
				...tool,
				execute: async (args, api, context) => {
					const result = await tool.execute(args, api, context);
					// The built-in has returned to its wrapper, but Durable has not committed the tool reply.
					process.send?.("bash-handoff-committed");
					await awaitWithContext(release.promise, context);
					return result;
				},
			}),
		},
	],
});

try {
	if (mode === "bash-stop" || mode === "bash-handoff" || mode === "bash-busy") {
		await writeFile(join(directory, "bash-keepalive"), "");
	}
	const daemon = await startDaemon({
		directory,
		models,
		agent: { model: { provider: "faux", modelId: "faux-1" }, maxTurns: 100, cwd: directory },
		bashHandoffMs: mode === "bash-handoff" || mode === "bash-busy" ? 25 : undefined,
		extensions: [
			defineExtension({ name: "offline-fixture", tools: [record, hold] }),
			...(mode === "bash-handoff" ? [bashBarrier] : []),
		],
	});
	process.send?.("ready");
	if (mode === "demo") {
		process.stdout.write(`${daemon.socket}\n`);
	}
	process.once("SIGTERM", () => {
		release.resolve();
		void daemon.close().then(() => {
			if (process.connected) {
				process.disconnect?.();
			}
		});
	});
} catch (error) {
	if (
		!process.send ||
		!error ||
		typeof error !== "object" ||
		!("code" in error) ||
		error.code !== "EADDRINUSE"
	) {
		throw error;
	}
	process.send("writer-busy", () => process.disconnect?.());
}
