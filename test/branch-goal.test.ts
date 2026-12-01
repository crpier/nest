// Exercise continuation against real Durable admission, compaction, and SQLite recovery with a faux model.
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, defineExtension, defineTool, Harness } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { obj } from "@earendil-works/pi-schema";
import { createBashExtension } from "../src/bash-jobs.ts";
import { createBranchGoals, goalPending } from "../src/branch-goal.ts";
import {
	BranchRuntime,
	branchRuntimeExtension,
	branchSettings,
	hasPendingManualCompaction,
} from "../src/branch-runtime.ts";
import { delegationExtension } from "../src/delegation.ts";
import { GoalInput } from "../src/prompt-entries.ts";
import { recordSessionStart } from "../src/session-catalog.ts";

const round = defineTool({
	name: "fixture_round",
	description: "Open a tool boundary",
	parameters: obj({}),
	execute: async () => ({ output: [] }),
});

void test("interactive prompts manage a goal through its current revision", { timeout: 8000 }, async (t) => {
	const fixture = await setup(t);
	const { root, branches, goals } = await fixture.open();
	fixture.faux.setResponses([
		toolCall("manage_goal", { action: "status" }),
		({ messages }) => {
			assert.match(JSON.stringify(messages.at(-1)), /off/);
			return toolCall("manage_goal", {
				action: "set",
				revision: 0,
				objective: "Verify the fixture",
				maxTurns: 3,
			});
		},
		({ messages }) => {
			assert.match(JSON.stringify(messages.at(-1)), /active/);
			return toolCall("manage_goal", { action: "pause", revision: 0 });
		},
		({ messages }) => {
			assert.match(JSON.stringify(messages.at(-1)), /The goal changed/);
			return toolCall("manage_goal", { action: "pause", revision: 1 });
		},
		({ messages }) => {
			assert.match(JSON.stringify(messages.at(-1)), /paused/);
			return fauxAssistantMessage("Goal saved and paused.");
		},
		toolCall("manage_goal", { action: "resume", revision: 2 }),
		({ messages }) => {
			assert.match(JSON.stringify(messages.at(-1)), /active/);
			return toolCall("manage_goal", { action: "clear", revision: 3 });
		},
		({ messages }) => {
			assert.match(JSON.stringify(messages.at(-1)), /off/);
			return fauxAssistantMessage("Goal cleared.");
		},
	]);
	await branches.submit(
		root.id,
		{
			requestId: "interactive-goal",
			mode: "followUp",
			text: "Set a three-turn goal to verify the fixture, then pause it.",
		},
		context,
	);
	await root.waitForIdle(context);
	const paused = await goals.status(root.id, context);
	assert.equal(paused?.status, "paused");
	assert.equal(paused?.revision, 2);
	assert.equal(paused.maxTurns, 3);
	assert.equal(paused.turns, 0);
	await branches.submit(
		root.id,
		{ requestId: "interactive-clear", mode: "followUp", text: "Resume this goal, then clear it." },
		context,
	);
	await root.waitForIdle(context);
	assert.deepEqual(await goals.status(root.id, context), { status: "off", revision: 4 });
});

void test(
	"a goal continuation can report progress but cannot change goal policy",
	{ timeout: 8000 },
	async (t) => {
		const fixture = await setup(t);
		const { root, goals } = await fixture.open();
		fixture.faux.setResponses([
			toolCall("manage_goal", { action: "clear", revision: 2 }),
			({ messages }) => {
				assert.match(JSON.stringify(messages.at(-1)), /Only an interactive prompt/);
				return toolCall("update_goal", { status: "complete", reason: "The fixture passed." });
			},
			fauxAssistantMessage("Verified."),
		]);
		await goals.change(
			root.id,
			{ action: "set", revision: 0, objective: "Verify the fixture", maxTurns: 1 },
			context,
		);
		await until(async () => (await goals.status(root.id, context))?.status === "complete");
		await root.waitForIdle(context);
		const goal = await goals.status(root.id, context);
		assert.equal(goal?.status, "complete");
		assert.equal(goal.objective, "Verify the fixture");
		assert.equal(goal.maxTurns, 1);
	},
);

void test("a worker transition invalidates an earlier goal revision", { timeout: 8000 }, async (t) => {
	const fixture = await setup(t);
	const { root, goals } = await fixture.open();
	const reply = Promise.withResolvers<void>();
	t.after(() => reply.resolve());
	fixture.faux.setResponses([
		async () => {
			await reply.promise;
			return fauxAssistantMessage("One automatic turn.");
		},
	]);
	await goals.change(
		root.id,
		{ action: "set", revision: 0, objective: "Check the fixture", maxTurns: 1 },
		context,
	);
	await until(async () => {
		const goal = await goals.status(root.id, context);
		return goal?.status === "active" && goal.turns === 1;
	});
	const before = await goals.status(root.id, context);
	assert.equal(before?.status, "active");
	reply.resolve();
	await until(async () => (await goals.status(root.id, context))?.status === "budget-limited");
	await assert.rejects(
		goals.change(root.id, { action: "clear", revision: before.revision }, context),
		/goal changed/i,
	);
	assert.equal((await goals.status(root.id, context))?.status, "budget-limited");
});

void test(
	"a terminal worker fences stale controls and stops counting as pending",
	{ timeout: 8000 },
	async (t) => {
		const fixture = await setup(t);
		const { root, goals, harness } = await fixture.open();
		const release = Promise.withResolvers<void>();
		t.after(() => release.resolve());
		fixture.faux.setResponses([
			async () => {
				await release.promise;
				return fauxAssistantMessage("Done.");
			},
		]);
		await goals.change(root.id, { action: "set", revision: 0, objective: "Check the fixture" }, context);
		await until(async () => {
			const goal = await goals.status(root.id, context);
			return goal?.status === "active" && goal.turns === 1;
		});
		const active = await goals.status(root.id, context);
		assert.equal(active?.status, "active");
		assert.equal(await root.commit((tx) => goalPending(tx, root.id), context), true);
		const task = (await harness.inspect(context)).tasks.find(
			({ record }) => record.kind === "nest.branch-goal",
		);
		assert.ok(task);
		await harness.abortTask(task.record.id, context);
		await harness.waitForTask(task.record.id, context);
		const paused = await goals.status(root.id, context);
		assert.equal(paused?.status, "paused");
		assert.equal(paused.reason, "worker-failed");
		assert.equal(paused.revision, active.revision + 1);
		assert.equal(await root.commit((tx) => goalPending(tx, root.id), context), false);
		await assert.rejects(
			goals.change(root.id, { action: "clear", revision: active.revision }, context),
			/goal changed/i,
		);
		assert.deepEqual(await goals.change(root.id, { action: "clear", revision: paused.revision }, context), {
			revision: paused.revision + 1,
			status: "off",
		});
		release.resolve();
		await root.waitForIdle(context);
	},
);

void test(
	"steering, follow-ups and a queued compaction all get ahead of a goal continuation",
	{ timeout: 8000 },
	async (t) => {
		const fixture = await setup(t);
		const { root, branches, goals } = await fixture.open();
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		t.after(() => release.resolve());
		const calls: Array<string> = [];
		fixture.faux.setResponses([
			async ({ messages }, options) => {
				options?.signal?.addEventListener("abort", () => release.resolve(), { once: true });
				assert.match(JSON.stringify(messages.at(-1)), /not a new human request/);
				calls.push("goal 1");
				started.resolve();
				await release.promise;
				return toolCall(round.name, {});
			},
			({ messages }) => {
				assert.match(JSON.stringify(messages), /first correction/);
				assert.match(JSON.stringify(messages), /second correction/);
				calls.push("steers");
				return fauxAssistantMessage("steered answer ".repeat(64));
			},
			({ messages }) => {
				assert.match(JSON.stringify(messages.at(-1)), /follow-up A/);
				calls.push("A");
				return fauxAssistantMessage("first queued answer ".repeat(64));
			},
			({ messages }) => {
				assert.match(JSON.stringify(messages.at(-1)), /follow-up B/);
				calls.push("B");
				return fauxAssistantMessage("second queued answer ".repeat(64));
			},
			({ messages }) => {
				assert.match(JSON.stringify(messages), /context summarization assistant/);
				calls.push("compact");
				return fauxAssistantMessage("fixture summary");
			},
			({ messages }) => {
				assert.match(JSON.stringify(messages), /fixture summary/);
				assert.match(JSON.stringify(messages.at(-1)), /Verify the exact objective/);
				calls.push("goal 2");
				return toolCall("update_goal", { status: "complete", reason: "Fixture verified all requirements" });
			},
			fauxAssistantMessage("Complete."),
		]);
		await goals.change(
			root.id,
			{ action: "set", revision: 0, objective: "Verify the exact objective" },
			context,
		);
		await started.promise;
		const fork = await branches.forkStart(root.id, { id: "without-goal" }, context);
		assert.ok(fork.status === "forked");
		assert.deepEqual(await goals.status(fork.branch, context), { status: "off", revision: 0 });
		await branches.submit(root.id, { requestId: "s1", mode: "steer", text: "first correction" }, context);
		await branches.submit(root.id, { requestId: "s2", mode: "steer", text: "second correction" }, context);
		await branches.submit(root.id, { requestId: "a", mode: "followUp", text: "follow-up A" }, context);
		const compact = await branches.queueCompaction(root.id, context);
		await branches.submit(root.id, { requestId: "b", mode: "followUp", text: "follow-up B" }, context);
		release.resolve();
		assert.equal((await compact.completion).status, "compacted");
		await until(async () => (await goals.status(root.id, context))?.status === "complete");
		await root.waitForIdle(context);
		assert.deepEqual(calls, ["goal 1", "steers", "A", "B", "compact", "goal 2"]);
		const completed = await goals.status(root.id, context);
		assert.ok(completed?.status === "complete");
		assert.equal(completed.evidence, "Fixture verified all requirements");
		const entries = (await root.entries({}, 50, undefined, context)).items.filter(GoalInput.is);
		assert.equal(entries.length, 2);
	},
);

void test(
	"a blocked goal stays blocked through human work and reopen, then resumes with its remaining budget",
	{ timeout: 8000 },
	async (t) => {
		const fixture = await setup(t);
		const opened = await fixture.open();
		fixture.faux.setResponses([
			toolCall("update_goal", { status: "blocked", reason: "Choose a fixture" }),
			fauxAssistantMessage("Waiting for a choice."),
		]);
		await opened.goals.change(
			opened.root.id,
			{ action: "set", revision: 0, objective: "Verify a fixture", maxTurns: 2 },
			context,
		);
		await until(async () => (await opened.goals.status(opened.root.id, context))?.status === "blocked");
		await opened.root.waitForIdle(context);
		await opened.close();
		const { root, goals, branches } = await fixture.open();
		fixture.faux.setResponses([fauxAssistantMessage("Choice noted."), fauxAssistantMessage("Not done yet.")]);
		const human = await branches.submit(
			root.id,
			{ requestId: "choice", mode: "followUp", text: "Use fixture A" },
			context,
		);
		assert.equal((await human.wait(context)).status, "done");
		const blocked = await goals.status(root.id, context);
		assert.ok(blocked?.status === "blocked");
		assert.equal(blocked.reason, "Choose a fixture");
		assert.equal(blocked.turns, 1);
		await assert.rejects(goals.change(root.id, { action: "resume", revision: 1 }, context), /goal changed/i);
		await goals.change(root.id, { action: "resume", revision: blocked.revision }, context);
		await until(async () => (await goals.status(root.id, context))?.status === "budget-limited");
		assert.equal(fixture.faux.state.callCount, 4);
		assert.equal((await root.entries({}, 50, undefined, context)).items.filter(GoalInput.is).length, 2);
	},
);

void test(
	"a goal waits for a tracked Bash report and its turn without sampling while the job runs",
	{ timeout: 8000 },
	async (t) => {
		const fixture = await setup(t);
		const { root, goals } = await fixture.open();
		const gate = join(fixture.directory, "release");
		fixture.faux.setResponses([
			toolCall("bash", { command: "until test -f release; do sleep 0.02; done; printf fixture-ready" }),
			({ messages }) => {
				const message = JSON.stringify(messages.at(-1));
				const job = /Bash job (\d+)/.exec(message)?.[1];
				assert.ok(job, message);
				return toolCall("update_goal", { status: "waiting", job });
			},
			fauxAssistantMessage("Waiting for the job."),
			({ messages }) => {
				assert.match(JSON.stringify(messages.at(-1)), /fixture-ready/);
				return fauxAssistantMessage("Handled the job report.");
			},
			({ messages }) => {
				assert.match(JSON.stringify(messages), /Handled the job report/);
				return toolCall("update_goal", { status: "complete", reason: "Job checked the fixture" });
			},
			fauxAssistantMessage("Done."),
		]);
		await goals.change(
			root.id,
			{ action: "set", revision: 0, objective: "Check the fixture report" },
			context,
		);
		await until(async () => (await goals.status(root.id, context))?.status === "waiting");
		await root.waitForIdle(context);
		assert.equal(fixture.faux.state.callCount, 3);
		await writeFile(gate, "");
		await until(async () => (await goals.status(root.id, context))?.status === "complete");
		await root.waitForIdle(context);
		assert.equal(fixture.faux.state.callCount, 6);
	},
);

void test(
	"an admitted goal turn reopens on the same input and Stop prevents another continuation",
	{ timeout: 8000 },
	async (t) => {
		const fixture = await setup(t);
		const opened = await fixture.open();
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		fixture.faux.setResponses([
			async (_request, options) => {
				options?.signal?.addEventListener("abort", () => release.resolve(), { once: true });
				started.resolve();
				await release.promise;
				return fauxAssistantMessage("Old execution.");
			},
		]);
		await opened.goals.change(
			opened.root.id,
			{ action: "set", revision: 0, objective: "Recover one occurrence" },
			context,
		);
		await started.promise;
		const old = await opened.goals.status(opened.root.id, context);
		assert.ok(old?.status === "active" && old.submissionId !== undefined);
		const close = opened.close();
		release.resolve();
		await close;
		const recovered = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		fixture.faux.setResponses([
			async (_request, options) => {
				options?.signal?.addEventListener("abort", () => finish.resolve(), { once: true });
				recovered.resolve();
				await finish.promise;
				return fauxAssistantMessage("Recovered execution.");
			},
		]);
		const reopened = await fixture.open();
		await recovered.promise;
		const current = await reopened.goals.status(reopened.root.id, context);
		assert.ok(current?.status === "active");
		assert.equal(current.submissionId, old.submissionId);
		await reopened.branches.stop(reopened.root.id, context);
		await reopened.root.waitForIdle(context);
		const paused = await reopened.goals.status(reopened.root.id, context);
		assert.ok(paused?.status === "paused");
		assert.equal(paused.reason, "foreground-stop");
		assert.equal(paused.turns, 1);
		assert.equal(
			(await reopened.root.entries({}, 50, undefined, context)).items.filter(GoalInput.is).length,
			1,
		);
	},
);

void test(
	"a goal can wait for its delegate's report, not just the delegate's answer",
	{ timeout: 8000 },
	async (t) => {
		const fixture = await setup(t);
		const { root, goals } = await fixture.open();
		const release = Promise.withResolvers<void>();
		const reportStarted = Promise.withResolvers<void>();
		const reportFinished = Promise.withResolvers<void>();
		fixture.faux.setResponses([
			toolCall("delegate", { brief: "Check the isolated fixture" }),
			...Array.from(
				{ length: 3 },
				() =>
					async ({ messages }: { messages: ReadonlyArray<unknown> }, options?: { signal?: AbortSignal }) => {
						const last = JSON.stringify(messages.at(-1));
						if (/Check the isolated fixture/.test(last)) {
							options?.signal?.addEventListener("abort", () => release.resolve(), { once: true });
							await release.promise;
							return fauxAssistantMessage("The delegate checked it.");
						}
						const child = /Subagent (\d+) started/.exec(last)?.[1];
						if (child !== undefined) {
							return toolCall("update_goal", { status: "waiting", delegate: Number(child) });
						}
						assert.match(last, /waiting/);
						assert.doesNotMatch(last, /harness/);
						return fauxAssistantMessage("Waiting for the delegate.");
					},
			),
			async ({ messages }, options) => {
				options?.signal?.addEventListener("abort", () => reportFinished.resolve(), { once: true });
				assert.match(JSON.stringify(messages.at(-1)), /The delegate checked it/);
				reportStarted.resolve();
				await reportFinished.promise;
				return fauxAssistantMessage("Delegate report handled.");
			},
			toolCall("update_goal", { status: "complete", reason: "Delegate verified the fixture" }),
			fauxAssistantMessage("Done."),
		]);
		await goals.change(
			root.id,
			{ action: "set", revision: 0, objective: "Verify using a delegate" },
			context,
		);
		await until(async () => (await goals.status(root.id, context))?.status === "waiting");
		const waiting = await goals.status(root.id, context);
		assert.ok(waiting?.status === "waiting");
		assert.equal(waiting.work.kind, "delegate");
		await root.waitForIdle(context);
		assert.equal(fixture.faux.state.callCount, 4);
		release.resolve();
		await reportStarted.promise;
		assert.equal((await goals.status(root.id, context))?.status, "waiting");
		reportFinished.resolve();
		await until(async () => (await goals.status(root.id, context))?.status === "complete");
		await root.waitForIdle(context);
		assert.equal(fixture.faux.state.callCount, 7);
	},
);

function toolCall(name: string, args: Parameters<typeof fauxToolCall>[1]) {
	return fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" });
}

async function setup(t: TestContext) {
	const directory = await mkdtemp(join(tmpdir(), "nest-goal-"));
	const models = createModels();
	const faux = fauxProvider();
	models.setProvider(faux.provider);
	let opened: Harness | undefined;
	t.after(async () => {
		await opened?.close(context);
		await rm(directory, { recursive: true, force: true });
	});
	return {
		directory,
		faux,
		async open() {
			const registry = createRegistry();
			registry.install(branchRuntimeExtension);
			registry.install(delegationExtension);
			const goal = createBranchGoals(() => harness, hasPendingManualCompaction);
			registry.install(goal.extension);
			registry.install(createBashExtension(() => harness, directory, 50));
			registry.install(defineExtension({ name: "nest.goal-fixture", tools: [round] }));
			const storage = await openNodeSqliteStorage(join(directory, "goal.sqlite"));
			const harness = await Harness.open(
				storage,
				{
					models,
					registry,
					settings: { ...branchSettings, compaction: { enabled: false, keepRecentTokens: 20 } },
				},
				context,
			);
			opened = harness;
			const root = await harness.root(context, {
				agent: { cwd: directory, model: { provider: "faux", modelId: "faux-1" } },
				init: recordSessionStart,
			});
			harness.resume();
			return {
				root,
				harness,
				goals: goal.open(),
				branches: new BranchRuntime(harness),
				close: () => harness.close(context),
			};
		},
	};
}

async function until(check: () => Promise<boolean>) {
	for (let attempt = 0; attempt < 300; attempt++) {
		if (await check()) {
			return;
		}
		await delay(5);
	}
	assert.fail("Expected goal state was not reached");
}
