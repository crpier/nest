// Probe foreground completion and Bash handoff using only Pi Durable's published interfaces.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setImmediate, setTimeout as delay } from "node:timers/promises";
import { awaitWithContext, BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import type { FauxResponseStep } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import {
	fauxAssistantMessage,
	fauxProvider,
	fauxText,
	fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import {
	createRegistry,
	defineDoc,
	defineExtension,
	defineTask,
	defineTool,
	Harness,
} from "@earendil-works/pi-durable";
import type { TaskId } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { obj } from "@earendil-works/pi-schema";
import { gateStorage } from "./storage-gate.ts";

type Result = { pid: number; exitCode: number; output: string };
type State = { phase: "run" } | { phase: "report"; result: Result };
const stopPoints = [
	"during creation",
	"before timer",
	"after timer",
	"before marker SQLite write",
	"after marker SQLite write",
	"after handoff commit",
	"after running result",
] as const;
type StopPoint = (typeof stopPoints)[number];

const handoffMs = 25;
const jobKind = "probe.bash-job";
const markerKind = "probe.handoffs";
const fixture = String.raw`printf "%s\n" "$BASHPID" >> "$1"; if [[ "$2" != fast ]]; then IFS= read -r release || exit 2; fi; printf "finished pid=%s\n" "$BASHPID"`;

const Handoffs = defineDoc<{ jobs: Record<string, true> }>({
	kind: markerKind,
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ jobs: {} }),
	checkpointWhen: () => false,
});

void test("fast Bash completion stays foreground", { timeout: 10_000 }, () => probe("fast"));
for (const point of stopPoints) {
	void test(`conversation Stop ${point}`, { timeout: 10_000 }, () => probe(point));
}

function toolCall(name: string) {
	return fauxAssistantMessage([fauxToolCall(name, {})], { stopReason: "toolUse" });
}

async function probe(point: StopPoint | "fast"): Promise<void> {
	const directory = await mkdtemp(join(tmpdir(), "nest-handoff-"));
	const launches = join(directory, "launches");
	const context = withAbortSignal(AbortSignal.timeout(8000), BACKGROUND_CONTEXT);
	const entered = Promise.withResolvers<void>();
	const create = Promise.withResolvers<void>();
	const started = Promise.withResolvers<ChildProcess>();
	const closed = Promise.withResolvers<void>();
	const finished = Promise.withResolvers<Result>();
	const report = Promise.withResolvers<"foreground" | "handoff">();
	const stopPointReached = Promise.withResolvers<void>();
	const survivesStop =
		point === "before marker SQLite write" ||
		point === "after marker SQLite write" ||
		point === "after handoff commit" ||
		point === "after running result";
	let child: ChildProcess | undefined;
	let toolSignal: AbortSignal | undefined;
	let jobId: TaskId<Result> | undefined;
	let reportText: string | undefined;
	let fastResultSeen = false;
	let reportRequests = 0;

	async function pauseForStop(at: StopPoint, signal: AbortSignal | undefined): Promise<void> {
		if (at !== point) {
			return;
		}
		stopPointReached.resolve();
		await delay(30_000, undefined, { signal });
	}

	const job = defineTask<null, State, Result>({
		name: jobKind,
		version: 1,
		initial: () => ({ phase: "run" }),
		phases: {
			run: async (task, runtime, ctx) => {
				// This probe does not reconnect to OS processes after a daemon crash.
				assert.equal(task.restarts, undefined);
				const bash = spawn("bash", ["--noprofile", "--norc", "-c", fixture, "bash", launches, point], {
					cwd: directory,
					env: { PATH: process.env.PATH },
					stdio: ["pipe", "pipe", "inherit"],
					signal: runtime.signal,
				});
				child = bash;
				let output = "";
				bash.stdout.setEncoding("utf8").on("data", (chunk: string) => {
					output += chunk;
				});
				const exitCode = await new Promise<number>((resolve, reject) => {
					bash.once("spawn", () => started.resolve(bash));
					bash.once("error", reject);
					bash.once("close", (code, signal) => {
						closed.resolve();
						if (code === null) {
							reject(new Error(`Bash stopped by ${signal}`));
						} else {
							resolve(code);
						}
					});
				});
				assert.ok(bash.pid);
				const result = { pid: bash.pid, exitCode, output: output.trimEnd() };
				finished.resolve(result);
				// Exit can race the marker write. Only a committed handoff may send a follow-up.
				const destination = await awaitWithContext(report.promise, ctx);
				await runtime.commit(
					() =>
						destination === "handoff"
							? { status: "running", checkpoint: { phase: "report", result } }
							: { status: "terminal", outcome: { status: "completed", result } },
					ctx,
				);
			},
			report: async (task, runtime, ctx) => {
				const { result } = task.state.checkpoint;
				const conversation = await runtime.conversation(runtime.conversationId, ctx);
				assert.ok(conversation);
				reportText = `[Bash job ${task.id}] exit=${result.exitCode}; ${result.output}`;
				const draft = {
					type: "input",
					whenBusy: "followUp",
					requestId: `bash-report:${task.id}`,
					content: reportText,
				} as const;
				const first = await conversation.submit(draft, ctx);
				const retry = await conversation.submit(draft, ctx);
				assert.equal(retry.id, first.id);
				await runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result } }), ctx);
			},
		},
		abort: async (_task, runtime, ctx) => {
			if (child !== undefined) {
				await awaitWithContext(closed.promise, ctx);
			}
			await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx);
		},
	});

	const bash = defineTool({
		name: "bash_probe",
		description: "Run the fixed Bash fixture and hand it off after a short foreground wait.",
		parameters: obj({}),
		replay: "unsafe",
		execute: async (_args, api, ctx) => {
			toolSignal = ctx.abortSignal;
			entered.resolve();
			await awaitWithContext(create.promise, ctx);
			try {
				// The job owns Bash from launch. Handoff ends foreground waiting, not ownership.
				const id = await api.createTask(
					job,
					null,
					{ ownership: { kind: "conversation" }, background: true },
					ctx,
				);
				jobId = id;
				await pauseForStop("during creation", ctx.abortSignal);
				await awaitWithContext(started.promise, ctx);
				await pauseForStop("before timer", ctx.abortSignal);
				const timer = new AbortController();
				const signal = ctx.abortSignal ? AbortSignal.any([ctx.abortSignal, timer.signal]) : timer.signal;
				const winner = await Promise.race([
					finished.promise,
					// Use the production deadline in the fast case so slow CI cannot make it a handoff.
					delay(point === "fast" ? 120_000 : handoffMs, "timer" as const, { signal }),
				]).finally(() => timer.abort());
				if (winner !== "timer") {
					report.resolve("foreground");
					await api.waitForTask(id, ctx);
					return { output: [{ type: "text", text: winner.output }] };
				}
				await pauseForStop("after timer", ctx.abortSignal);
				await api.commit(async (tx) => {
					const handoffs = await tx.doc(Handoffs, api.conversationId);
					handoffs.jobs[id] = true;
				}, ctx);
				report.resolve("handoff");
				if (point === "before marker SQLite write" || point === "after marker SQLite write") {
					// Keep the tool from returning its result while Stop drains behind the write.
					await pauseForStop(point, ctx.abortSignal);
				}
				await pauseForStop("after handoff commit", ctx.abortSignal);
				return { output: [{ type: "text", text: `running:${id}` }] };
			} catch (error) {
				// The cancelled tool cannot use its invocation context for cleanup.
				const id = jobId;
				if (id !== undefined) {
					const handoffs = await harness.snapshot(Handoffs, api.conversationId, context);
					if (handoffs?.jobs[id] === true) {
						report.resolve("handoff");
					} else {
						await harness.abortTask(id, context);
						await harness.waitForTask(id, context);
					}
				}
				throw error;
			}
		},
	});
	const hold = defineTool({
		name: "hold_foreground",
		description: "Keep the conversation busy until Stop.",
		parameters: obj({}),
		execute: async (_args, _api, ctx) => {
			await pauseForStop("after running result", ctx.abortSignal);
			return {};
		},
	});

	const models = createModels();
	const faux = fauxProvider();
	models.setProvider(faux.provider);
	const checkRunningResult: FauxResponseStep = (request) => {
		const last = request.messages.at(-1);
		assert.equal(last?.role, "toolResult");
		assert.deepEqual(last?.content, [{ type: "text", text: `running:${jobId}` }]);
		return toolCall("hold_foreground");
	};
	faux.setResponses([
		toolCall("bash_probe"),
		...(point === "after running result" ? [checkRunningResult] : []),
		(request) => {
			if (point === "fast") {
				const last = request.messages.at(-1);
				assert.equal(last?.role, "toolResult");
				assert.deepEqual(last?.content, [{ type: "text", text: `finished pid=${child?.pid}` }]);
				fastResultSeen = true;
			} else {
				assert.ok(reportText);
				assert.equal(request.messages.findLast((message) => message.role === "user")?.content, reportText);
				reportRequests += 1;
			}
			return fauxAssistantMessage([fauxText("Test result received.")]);
		},
	]);
	const registry = createRegistry();
	registry.install(defineExtension({ name: "handoff-probe", tasks: [job], tools: [bash, hold] }));
	const storage = await openNodeSqliteStorage(join(directory, "probe.sqlite"));
	const gate =
		point === "during creation"
			? gateStorage(
					storage,
					(write) => write.type === "task" && write.value.kind === jobKind,
					"before SQLite",
				)
			: point === "before marker SQLite write" || point === "after marker SQLite write"
				? gateStorage(
						storage,
						(write) => write.type === "document.create" && write.record.kind === markerKind,
						point === "before marker SQLite write" ? "before SQLite" : "after SQLite",
					)
				: undefined;
	const harness = await Harness.open(gate?.storage ?? storage, { models, registry }, context);
	try {
		const conversation = await harness.root(context, {
			agent: { model: { provider: "faux", modelId: "faux-1" } },
		});
		const original = await conversation.submit({ type: "input", content: "Run the Bash fixture." }, context);
		await awaitWithContext(entered.promise, context);
		const queued =
			point === "fast"
				? undefined
				: await conversation.submit(
						{ type: "input", whenBusy: "followUp", content: "This must be withdrawn." },
						context,
					);
		if (queued) {
			assert.equal((await queued.status(context)).status, "queued");
		}
		create.resolve();
		if (point === "fast") {
			assert.equal((await original.wait(context)).status, "done");
			await conversation.waitForIdle(context);
			assert.equal(fastResultSeen, true);
			assert.ok(jobId);
			const pid = child?.pid;
			assert.ok(pid);
			assert.deepEqual((await harness.waitForTask(jobId, context)).state.outcome, {
				status: "completed",
				result: { pid, exitCode: 0, output: `finished pid=${pid}` },
			});
			assert.equal(await harness.snapshot(Handoffs, conversation.id, context), undefined);
			assert.equal(reportText, undefined);
			assert.equal(await readFile(launches, "utf8"), `${pid}\n`);
			return;
		}

		const pausedWrite = gate ? await awaitWithContext(gate.reached, context) : undefined;
		const pid =
			point === "during creation" ? undefined : (await awaitWithContext(started.promise, context)).pid;
		if (!gate) {
			await awaitWithContext(stopPointReached.promise, context);
			assert.ok(jobId);
			const handoffs = await harness.snapshot(Handoffs, conversation.id, context);
			assert.equal(handoffs?.jobs[jobId] === true, survivesStop);
		}
		let stopSettled = false;
		const stop = conversation.abort(context).finally(() => {
			stopSettled = true;
		});
		// Observe rejection even if an assertion fails while the write is gated.
		void stop.catch(() => {});
		if (gate) {
			await setImmediate();
			assert.equal(stopSettled, false);
			assert.equal(toolSignal?.aborted, false);
			if (point === "during creation") {
				assert.equal(child, undefined);
				assert.equal(jobId, undefined);
			} else {
				assert.equal(child?.exitCode, null);
				assert.equal(child?.signalCode, null);
			}
			// A receipt means SQLite is durable, not that Durable has published the batch.
			assert.equal(gate.receipts(), point === "after marker SQLite write" ? 1 : 0);
			gate.release();
		}
		await stop;
		if (point === "during creation") {
			assert.equal(pausedWrite?.type, "task");
			assert.equal(jobId, pausedWrite.value.id);
		}
		if (gate) {
			assert.equal(gate.receipts(), 1);
			assert.equal(toolSignal?.aborted, true);
		}
		assert.ok(jobId);
		const handoffs = await harness.snapshot(Handoffs, conversation.id, context);
		assert.deepEqual(handoffs, survivesStop ? { jobs: { [jobId]: true } } : undefined);
		assert.ok(queued);
		for (const submission of [original, queued]) {
			const settled = await submission.wait(context);
			assert.equal(settled.status, "unanswered");
			assert.equal(settled.reason, "aborted");
		}
		assert.equal(reportRequests, 0);
		if (!survivesStop) {
			const settledJob = await harness.waitForTask(jobId, context);
			assert.equal(settledJob.state.outcome.status, "aborted");
			if (child !== undefined) {
				assert.equal(child.signalCode, "SIGTERM");
			}
			assert.equal(reportText, undefined);
			return;
		}
		assert.ok(pid);
		assert.equal(child?.pid, pid);
		assert.equal(child.exitCode, null);
		assert.equal(child.signalCode, null);
		assert.ok(child.stdin);
		child.stdin.end("finish\n");

		const settledJob = await harness.waitForTask(jobId, context);
		assert.deepEqual(settledJob.state.outcome, {
			status: "completed",
			result: { pid, exitCode: 0, output: `finished pid=${pid}` },
		});
		await conversation.waitForIdle(context);
		const history = await conversation.entries({}, 30, undefined, context);
		const reports = history.items.filter((entry) =>
			entry.model?.some((message) => message.role === "user" && message.content === reportText),
		);
		assert.equal(reports.length, 1);
		assert.equal(reportRequests, 1);
		assert.equal(await readFile(launches, "utf8"), `${pid}\n`);
	} finally {
		gate?.release();
		create.resolve();
		child?.kill();
		await harness.close(BACKGROUND_CONTEXT);
		await rm(directory, { recursive: true, force: true });
	}
}
