// Exercise Durable wakeups, branch ownership, and loop revisions without wall-clock waits or live models.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { FauxResponseFactory } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import type { SetTimer } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { BranchLoops, createLoopExtension } from "../src/branch-loop.ts";
import { BranchRuntime, branchRuntimeExtension, branchSettings } from "../src/branch-runtime.ts";
import { LoopInput } from "../src/prompt-entries.ts";
import { recordSessionStart } from "../src/session-catalog.ts";

void test(
	"two forks run independent loops in parallel and the agent can stop its own loop",
	{ timeout: 10_000 },
	async (t) => {
		const fixture = await setup(t);
		const { faux, clock } = fixture;
		const { harness, root, branches, loops } = await fixture.open();
		const first = await branches.forkStart(root.id, { id: "first" }, context);
		const second = await branches.forkStart(root.id, { id: "second" }, context);
		assert.ok(first.status === "forked" && second.status === "forked");
		const startedA = Promise.withResolvers<void>();
		const startedB = Promise.withResolvers<void>();
		const releaseA = Promise.withResolvers<void>();
		const releaseB = Promise.withResolvers<void>();
		t.after(() => {
			releaseA.resolve();
			releaseB.resolve();
		});
		let stops = 0;
		const step: FauxResponseFactory = async ({ messages }) => {
			const last = String(messages.at(-1)?.content);
			if (last.endsWith("Alpha")) {
				startedA.resolve();
				await releaseA.promise;
				return fauxAssistantMessage("Alpha answered.");
			}
			assert.match(last, /Scheduled loop iteration.*\n\nBeta/);
			startedB.resolve();
			await releaseB.promise;
			return fauxAssistantMessage([fauxToolCall("manage_loop", { action: "stop", revision: 1 })], {
				stopReason: "toolUse",
			});
		};
		faux.setResponses([
			step,
			step,
			({ messages }) => {
				assert.match(JSON.stringify(messages.at(-1)), /"off"|off/);
				stops++;
				return fauxAssistantMessage("Beta completed and stopped.");
			},
		]);
		for (const [branch, instruction] of [
			[first.branch, "Alpha"],
			[second.branch, "Beta"],
		] as const) {
			assert.deepEqual(await loops.status(branch, context), { status: "off", revision: 0 });
			await loops.change(branch, { action: "set", revision: 0, intervalMs: 10_000, instruction }, context);
		}
		const descendant = await branches.forkStart(first.branch, { id: "no-loop-copy" }, context);
		assert.ok(descendant.status === "forked");
		assert.deepEqual(await loops.status(descendant.branch, context), { status: "off", revision: 0 });
		assert.deepEqual(await loops.status(root.id, context), { status: "off", revision: 0 });
		await eventually(() => clock.pendingAt(clock.now() + 10_000));
		clock.advance(9999);
		assert.equal(faux.state.callCount, 0);
		clock.advance(1);
		await Promise.all([startedA.promise, startedB.promise]);
		assert.equal((await loops.status(first.branch, context))?.status, "running");
		assert.equal((await loops.status(second.branch, context))?.status, "running");
		await loops.change(first.branch, { action: "stop", revision: 1 }, context);
		await assert.rejects(
			loops.change(
				first.branch,
				{ action: "set", revision: 1, intervalMs: 10_000, instruction: "Stale" },
				context,
			),
			/loop changed/i,
		);
		releaseA.resolve();
		releaseB.resolve();
		for (const id of [first.branch, second.branch]) {
			const branch = await harness.conversation(id, context);
			assert.ok(branch);
			await branch.waitForIdle(context);
			assert.equal((await branch.entries({}, 50, undefined, context)).items.filter(LoopInput.is).length, 1);
			assert.deepEqual(await loops.status(id, context), { revision: 2, status: "off" });
		}
		assert.equal(stops, 1);
		assert.equal(faux.state.callCount, 3);
	},
);

void test(
	"a due loop waits behind foreground work and coalesces overdue ticks across reopening",
	{ timeout: 10_000 },
	async (t) => {
		const fixture = await setup(t);
		const { clock, faux } = fixture;
		const opened = await fixture.open();
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		t.after(() => release.resolve());
		faux.setResponses([
			async () => {
				started.resolve();
				await release.promise;
				return fauxAssistantMessage("Interactive work completed.");
			},
			({ messages }) => {
				assert.match(JSON.stringify(messages), /Interactive work completed/);
				return fauxAssistantMessage("Scheduled check answered.");
			},
		]);
		await opened.loops.change(
			opened.root.id,
			{ action: "set", revision: 0, intervalMs: 10_000, instruction: "Check progress." },
			context,
		);
		const interactive = await opened.branches.submit(
			opened.root.id,
			{ requestId: "manual", text: "Interactive work", mode: "followUp" },
			context,
		);
		await started.promise;
		await eventually(() => clock.pendingAt(clock.now() + 10_000));
		clock.advance(10_000);
		await eventually(() => clock.pendingAt(clock.now() + 2000));
		assert.equal(faux.state.callCount, 1);
		assert.equal((await opened.loops.status(opened.root.id, context))?.status, "waiting");
		release.resolve();
		assert.equal((await interactive.wait(context)).status, "done");
		await opened.root.waitForIdle(context);
		await opened.close();
		clock.advance(100_000);
		const reopened = await fixture.open();
		await eventually(() => faux.state.callCount === 2);
		await reopened.root.waitForIdle(context);
		await eventually(() => clock.pendingAt(clock.now() + 2000));
		clock.advance(2000);
		const next = clock.now() + 8000;
		await eventually(() => clock.pendingAt(next));
		const status = await reopened.loops.status(reopened.root.id, context);
		assert.ok(status?.status === "waiting");
		assert.equal(status.nextAt, next);
		assert.equal(status.last?.status, "answered");
		assert.equal(
			(await reopened.root.entries({}, 50, undefined, context)).items.filter(LoopInput.is).length,
			1,
		);
		await reopened.branches.stop(reopened.root.id, context);
		const paused = await reopened.loops.status(reopened.root.id, context);
		assert.ok(paused?.status === "paused");
		assert.equal(paused.reason, "foreground-stop");
		clock.advance(20_000);
		assert.equal(faux.state.callCount, 2);
	},
);

void test(
	"the agent may set a loop from a human turn, but an iteration cannot extend it",
	{ timeout: 10_000 },
	async (t) => {
		const fixture = await setup(t);
		const { faux, clock } = fixture;
		const { root, loops, branches } = await fixture.open();
		const instruction = "Check once.";
		const set = (revision: number) =>
			fauxAssistantMessage(
				[fauxToolCall("manage_loop", { action: "set", revision, intervalMs: 10_000, instruction })],
				{ stopReason: "toolUse" },
			);
		faux.setResponses([
			set(0),
			({ messages }) => {
				assert.match(JSON.stringify(messages.at(-1)), /waiting/);
				return fauxAssistantMessage("Loop set.");
			},
			set(1),
			({ messages }) => {
				assert.match(JSON.stringify(messages.at(-1)), /Only an interactive prompt can change/);
				return fauxAssistantMessage("No other schedule created.");
			},
		]);
		const prompt = await branches.submit(
			root.id,
			{ text: "Schedule a check every ten seconds.", mode: "followUp", requestId: "human-config" },
			context,
		);
		assert.equal((await prompt.wait(context)).status, "done");
		await root.waitForIdle(context);
		const waiting = await loops.status(root.id, context);
		assert.ok(waiting?.status === "waiting");
		assert.equal(waiting.revision, 1);
		await eventually(() => clock.pendingAt(waiting.nextAt));
		clock.advance(10_000);
		await eventually(() => faux.state.callCount === 4);
		await root.waitForIdle(context);
		await eventually(() => clock.pendingAt(clock.now() + 2000));
		clock.advance(2000);
		await eventually(() => clock.pendingAt(waiting.nextAt + 10_000));
		assert.equal((await loops.status(root.id, context))?.revision, 1);
	},
);

void test("an overdue loop expires without running after a long shutdown", { timeout: 10_000 }, async (t) => {
	const fixture = await setup(t);
	const { clock, faux } = fixture;
	const opened = await fixture.open();
	const waiting = await opened.loops.change(
		opened.root.id,
		{ action: "set", revision: 0, intervalMs: 10_000, instruction: "Do not run after expiry" },
		context,
	);
	assert.ok(waiting?.status === "waiting");
	await eventually(() => clock.pendingAt(waiting.nextAt));
	await opened.close();
	clock.advance(waiting.expiresAt - clock.now());
	const reopened = await fixture.open();
	await eventually(async () => (await reopened.loops.status(reopened.root.id, context))?.status === "paused");
	const paused = await reopened.loops.status(reopened.root.id, context);
	assert.ok(paused?.status === "paused");
	assert.equal(paused.reason, "expired");
	assert.equal(faux.state.callCount, 0);
});

void test(
	"reopening after admission keeps the same loop entry and pauses on a terminal failure",
	{ timeout: 10_000 },
	async (t) => {
		const fixture = await setup(t);
		const { clock, faux } = fixture;
		const opened = await fixture.open();
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		t.after(() => release.resolve());
		faux.setResponses([
			async (_request, options) => {
				options?.signal?.addEventListener("abort", () => release.resolve(), { once: true });
				entered.resolve();
				await release.promise;
				return fauxAssistantMessage("Old invocation");
			},
		]);
		const armed = await opened.loops.change(
			opened.root.id,
			{ action: "set", revision: 0, intervalMs: 10_000, instruction: "Check failure recovery." },
			context,
		);
		assert.ok(armed?.status === "waiting");
		await eventually(() => clock.pendingAt(armed.nextAt));
		clock.advance(10_000);
		await entered.promise;
		const active = await opened.loops.status(opened.root.id, context);
		assert.ok(active?.status === "running" && active.submissionId !== undefined);
		const entries = (await opened.root.entries({}, 50, undefined, context)).items.filter(LoopInput.is);
		assert.equal(entries.length, 1);
		const closing = opened.close();
		release.resolve();
		await closing;
		faux.setResponses([fauxAssistantMessage("", { stopReason: "error", errorMessage: "Unauthorized" })]);
		const reopened = await fixture.open();
		const receipt = await reopened.harness.submission(active.submissionId, context);
		assert.equal((await receipt?.wait(context))?.status, "unanswered");
		await reopened.root.waitForIdle(context);
		clock.advance(2000);
		await eventually(
			async () => (await reopened.loops.status(reopened.root.id, context))?.status === "paused",
		);
		const paused = await reopened.loops.status(reopened.root.id, context);
		assert.ok(paused?.status === "paused");
		assert.equal(paused.reason, "turn-failed");
		assert.equal(paused.last?.entry, entries[0].id);
		assert.deepEqual(
			(await reopened.root.entries({}, 50, undefined, context)).items
				.filter(LoopInput.is)
				.map(({ id }) => id),
			[entries[0].id],
		);
	},
);

async function setup(t: TestContext) {
	const directory = await mkdtemp(join(tmpdir(), "nest-loop-"));
	const clock = fakeClock();
	const faux = fauxProvider();
	const models = createModels();
	models.setProvider(faux.provider);
	let closeCurrent: (() => Promise<void>) | undefined;
	t.after(async () => {
		await closeCurrent?.();
		await rm(directory, { recursive: true, force: true });
	});
	return {
		clock,
		faux,
		async open() {
			const registry = createRegistry();
			registry.install(branchRuntimeExtension);
			registry.install(createLoopExtension(() => harness));
			const storage = await openNodeSqliteStorage(join(directory, "loop.sqlite"));
			const harness = await Harness.open(
				storage,
				{ models, registry, settings: branchSettings, now: clock.now, setTimer: clock.setTimer },
				context,
			);
			closeCurrent = () => harness.close(context);
			const root = await harness.root(context, {
				agent: { model: { provider: "faux", modelId: "faux-1" } },
				init: recordSessionStart,
			});
			harness.resume();
			return {
				harness,
				root,
				branches: new BranchRuntime(harness),
				loops: new BranchLoops(harness, clock.now),
				close: closeCurrent,
			};
		},
	};
}

function fakeClock() {
	let time = 1_800_000_000_000;
	const timers = new Map<() => void, number>();
	const setTimer: SetTimer = (callback, ms, { background }) => {
		if (background) {
			return undefined;
		}
		timers.set(callback, time + ms);
		return () => {
			timers.delete(callback);
		};
	};
	return {
		now: () => time,
		setTimer,
		pendingAt: (at: number) => [...timers.values()].includes(at),
		advance(ms: number) {
			time += ms;
			const expired = [...timers].filter(([, until]) => until <= time);
			for (const [callback] of expired) {
				if (timers.delete(callback)) {
					callback();
				}
			}
		},
	};
}

async function eventually(predicate: () => boolean | Promise<boolean>) {
	for (let attempt = 0; attempt < 300; attempt++) {
		if (await predicate()) {
			return;
		}
		await delay(5);
	}
	assert.fail("Expected condition was not reached");
}
