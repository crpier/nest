// Run Bash under Durable ownership and turn a slow foreground call into a discoverable job.
import { setTimeout as delay } from "node:timers/promises";
import { awaitWithContext, BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import type { Context } from "@earendil-works/chord/context";
import { OutputBuffer } from "@earendil-works/chord/output";
import type { OutputLimits } from "@earendil-works/chord/output";
import { defineDoc, defineExtension, defineTask, defineTool } from "@earendil-works/pi-durable";
import type {
	ConversationId,
	EntryRecord,
	Harness,
	TaskId,
	TaskOutcome,
	TaskRuntime,
	Tx,
} from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { bool, obj, opt, str } from "@earendil-works/pi-schema";
import { readHeldPrompt, routeBackgroundReport } from "./branch-admission.ts";

type BashResult =
	| { kind: "exit"; exitCode: number; output: string }
	| { kind: "error"; message: string; output: string };
type InterruptedJob = { state: "interrupted"; message: string; acknowledged?: true };
type TerminalJob = (
	| { state: "completed"; exitCode: number }
	| { state: "failed" | "cancelled"; message: string }
	| InterruptedJob
) & { passive?: true };
type JobStatus = { state: "running" } | TerminalJob;
type Input = { call: TaskId; cwd: string; command: string };
type State = { phase: "run" };
type Runtime = TaskRuntime<Input, State, BashResult, Record<never, never>>;
type Foreground = {
	started: PromiseWithResolvers<void>;
	finished: PromiseWithResolvers<BashResult>;
	destination: PromiseWithResolvers<"foreground" | "followUp">;
};

/** Durable status of jobs that crossed the foreground handoff, independent of the tool reply. */
export const BashJobs = defineDoc<{ jobs: Record<string, JobStatus> }>({
	kind: "nest.bash-jobs",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ jobs: {} }),
	checkpointWhen: () => false,
});

/** Inspect and cancel jobs without exposing arbitrary Durable task cancellation. */
export class BashJobRuntime {
	readonly #harness: Harness;

	constructor(harness: Harness) {
		this.#harness = harness;
	}

	/** Return jobs that crossed handoff on the selected branch. */
	async list(target: ConversationId, context: Context) {
		return (await this.#harness.snapshot(BashJobs, target, context))?.jobs ?? {};
	}

	/** Cancel exactly one live handed-off job or return its prior outcome. */
	async cancel(target: ConversationId, id: TaskId, context: Context): Promise<JobStatus | undefined> {
		const status = (await this.list(target, context))[id];
		if (status?.state !== "running") {
			return status;
		}
		await this.#harness.abortTask(id, context);
		await this.#harness.waitForTask(id, context);
		return (await this.list(target, context))[id];
	}

	/** Record acceptance of one lost process handle without changing the job's outcome. */
	acknowledgeInterrupted(
		target: ConversationId,
		id: string,
		context: Context,
	): Promise<InterruptedJob | undefined> {
		return this.#harness.commit(async (tx) => {
			if (!(await tx.conversation(target))) {
				return undefined;
			}
			const { jobs } = await tx.doc(BashJobs, target);
			const job = jobs[id];
			if (job?.state !== "interrupted") {
				return undefined;
			}
			job.acknowledged = true;
			return { ...job };
		}, context);
	}
}

type BashDrainStatus = "waiting" | "drained" | "interrupted" | "report-failed";

/** Check a tracked job and its report without treating process exit as a filesystem guarantee. */
export async function bashDrainStatus(tx: Tx, target: ConversationId, id: string): Promise<BashDrainStatus> {
	const status = (await tx.doc(BashJobs, target)).jobs[id];
	if (!status) {
		throw new Error("Missing tracked Bash job");
	}
	if (status.state === "running") {
		return "waiting";
	}
	if (status.state === "interrupted" && !status.acknowledged) {
		return "interrupted";
	}
	if (status.passive) {
		return "drained";
	}
	const requestId = bashReportKey(id);
	const report = await tx.submissionByRequest(target, requestId);
	if (report?.status === "unanswered") {
		return "report-failed";
	}
	if (report?.status === "done") {
		return "drained";
	}
	if (!report && (await readHeldPrompt(tx, target, requestId))?.status === "cancelled") {
		return "report-failed";
	}
	return "waiting";
}

/** Build the Bash tool and its independently owned task for one daemon. */
export function createBashExtension(harness: () => Harness, defaultCwd: string, handoffMs = 120_000) {
	const foreground = new Map<TaskId, Foreground>();
	const startedHere = new Set<TaskId>();
	const restartMessage =
		"Bash was interrupted by a daemon restart. It may have run; inspect its effects before retrying.";
	const task = defineTask<Input, State, BashResult>({
		name: "nest.bash-job",
		version: 1,
		initial: () => ({ phase: "run" }),
		phases: {
			run: async ({ input, id }, runtime, context) => {
				const active = foreground.get(input.call);
				if (!active) {
					// An OS process does not have a recoverable handle in this daemon. Never launch it again.
					const message = restartMessage;
					const catalog = await runtime.snapshot(BashJobs, runtime.conversationId, context);
					if (catalog?.jobs[id]?.state === "running") {
						await reportJob(
							id,
							{ state: "interrupted", message },
							message,
							{ status: "failed", error: { message } },
							runtime,
							context,
						);
					} else {
						await runtime.commit(
							() => ({ status: "terminal", outcome: { status: "failed", error: { message } } }),
							context,
						);
					}
					return;
				}
				startedHere.add(id);
				active.started.resolve();
				const result = await runBash(input, withAbortSignal(runtime.signal, context));
				active.finished.resolve(result);
				// Bash can exit during the marker write. Wait for the foreground tool's delivery decision.
				const destination = await awaitWithContext(active.destination.promise, context);
				if (destination === "followUp") {
					const status: JobStatus =
						result.kind === "exit"
							? { state: "completed", exitCode: result.exitCode }
							: { state: "failed", message: result.message };
					await reportJob(
						id,
						status,
						formatResult(result),
						{ status: "completed", result },
						runtime,
						context,
					);
				} else {
					await runtime.commit(
						() => ({ status: "terminal", outcome: { status: "completed", result } }),
						context,
					);
				}
				startedHere.delete(id);
			},
		},
		abort: async ({ id }, runtime, context) => {
			const catalog = await runtime.snapshot(BashJobs, runtime.conversationId, context);
			if (catalog?.jobs[id]?.state === "running") {
				// Cancelling a recovered task cannot signal a process whose handle was lost with the daemon.
				const state = startedHere.has(id) ? "cancelled" : "interrupted";
				const message = state === "cancelled" ? "Bash job was cancelled." : restartMessage;
				await reportJob(id, { state, message }, message, { status: "aborted" }, runtime, context);
			} else {
				await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context);
			}
			startedHere.delete(id);
		},
	});
	const tool = defineTool({
		name: "bash",
		description:
			"Run Bash in the conversation's checkout. Slow commands continue as jobs and report back on completion.",
		parameters: obj({
			command: str({ description: "Bash command to run" }),
			foreground: opt(bool({ description: "Wait for completion without handing off to a job" })),
		}),
		replay: "unsafe",
		outputLimits: { maxBytes: 64 * 1024, maxLines: 2000, retain: "tail" },
		execute: async ({ command, foreground: stayForeground }, api, context) => {
			const cwd = (await api.agent(context)).cwd ?? defaultCwd;
			if (stayForeground === true) {
				const result = await runBash({ cwd, command }, context);
				return {
					isError: result.kind === "error" || result.exitCode !== 0,
					output: [{ type: "text", text: formatResult(result) }],
				};
			}
			const active: Foreground = {
				started: Promise.withResolvers(),
				finished: Promise.withResolvers(),
				destination: Promise.withResolvers(),
			};
			foreground.set(api.taskId, active);
			let id: TaskId<BashResult> | undefined;
			try {
				id = await api.createTask(
					task,
					{ call: api.taskId, cwd, command },
					{
						ownership: { kind: "conversation" },
						background: true,
					},
					context,
				);
				await awaitWithContext(active.started.promise, context);
				const timer = new AbortController();
				const signal = context.abortSignal
					? AbortSignal.any([timer.signal, context.abortSignal])
					: timer.signal;
				const result = await Promise.race([
					active.finished.promise,
					delay(handoffMs, "handoff" as const, { signal }),
				]).finally(() => timer.abort());
				if (result !== "handoff") {
					active.destination.resolve("foreground");
					await api.waitForTask(id, context);
					return {
						isError: result.kind === "error" || result.exitCode !== 0,
						output: [{ type: "text", text: formatResult(result) }],
					};
				}
				const jobId = id;
				await api.commit(async (tx) => {
					const catalog = await tx.doc(BashJobs, api.conversationId);
					catalog.jobs[jobId] = { state: "running" };
				}, context);
				active.destination.resolve("followUp");
				return {
					output: [
						{ type: "text", text: `Bash job ${id} is running. Its result will arrive as a follow-up.` },
					],
				};
			} catch (error) {
				if (id !== undefined) {
					const host = harness();
					// Stop cancels the tool's context, not its background job. Durable's committed marker decides.
					const catalog = await host.snapshot(BashJobs, api.conversationId, BACKGROUND_CONTEXT);
					if (catalog?.jobs[id]) {
						active.destination.resolve("followUp");
					} else {
						await host.abortTask(id, BACKGROUND_CONTEXT);
						await host.waitForTask(id, BACKGROUND_CONTEXT);
					}
				}
				throw error;
			} finally {
				foreground.delete(api.taskId);
			}
		},
	});
	return defineExtension({ name: "nest.bash", tasks: [task], tools: [tool] });
}

const outputLimits: OutputLimits = { maxBytes: 60 * 1024, maxLines: 1950, retain: "tail" };

async function runBash(
	{ cwd, command }: Pick<Input, "cwd" | "command">,
	context: Context,
): Promise<BashResult> {
	const env = new NodeExecutionEnv({ cwd });
	const output = new OutputBuffer(outputLimits);
	const result = await env.exec(
		["bash", "-c", command],
		{
			onOutput: (text) => {
				output.push(text);
			},
		},
		context,
	);
	output.end();
	const tail = output.snapshot();
	const text = tail.droppedBytes ? `[Earlier output omitted]\n${tail.text}` : tail.text;
	return result.ok
		? { kind: "exit", exitCode: result.value.exitCode, output: text }
		: { kind: "error", message: result.error.message, output: text };
}

function formatResult(result: BashResult): string {
	const status =
		result.kind === "exit" ? `Bash exited with code ${result.exitCode}.` : `Bash failed: ${result.message}`;
	return result.output ? `${status}\n${result.output}` : status;
}

/** Verify a legacy report against the originating background job and its placed submission. */
export async function isLegacyBashReport(tx: Tx, entry: EntryRecord, text: string) {
	const id = /^\[Bash job (\d+)\] /u.exec(text)?.[1];
	if (!id) {
		return false;
	}
	const { conversationId } = entry;
	const job = (await tx.doc(BashJobs, conversationId)).jobs[id];
	if (
		!job ||
		job.state === "running" ||
		job.passive ||
		(await tx.submissionByRequest(conversationId, bashReportKey(id)))?.entry !== entry.id
	) {
		return false;
	}
	if (job.state === "cancelled" || job.state === "interrupted") {
		return text === `[Bash job ${id}] ${job.message}`;
	}
	// The key came from the conversation's Bash job ledger. Durable resolves the actual task.
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion
	const task = await tx.task(Number(id) as TaskId);
	const result = task?.state.outcome;
	if (
		task?.kind !== "nest.bash-job" ||
		task.version !== 1 ||
		task.conversationId !== conversationId ||
		result?.status !== "completed"
	) {
		return false;
	}
	// This persisted task kind and version write BashResult as their completed outcome.
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion
	return text === `[Bash job ${id}] ${formatResult(result.result as BashResult)}`;
}

function bashReportKey(id: TaskId | string): string {
	return `nest.bash-report:${id}`;
}

async function reportJob(
	id: TaskId,
	status: TerminalJob,
	text: string,
	outcome: TaskOutcome<BashResult>,
	runtime: Runtime,
	context: Context,
) {
	const conversation = await runtime.conversation(runtime.conversationId, context);
	if (!conversation) {
		throw new Error("Bash job's conversation is missing");
	}
	// Commit status, the queued or admitted report, and the task outcome together.
	await runtime.commit(async (tx) => {
		const route = await routeBackgroundReport(tx, conversation, {
			requestId: bashReportKey(id),
			text: `[Bash job ${id}] ${text}`,
		});
		const catalog = await tx.doc(BashJobs, conversation.id);
		catalog.jobs[id] = route === "passive" ? { ...status, passive: true } : status;
		return { status: "terminal", outcome };
	}, context);
}
