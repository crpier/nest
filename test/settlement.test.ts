import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { BashJobRuntime, BashJobs } from "../src/bash-jobs.ts";
import {
	acceptLaterPrompt,
	advance,
	bashCall,
	Checkout,
	claim,
	createBranch,
	openProbe,
	releaseLaterPrompt,
	requestSettlement,
} from "./fixtures/settlement.ts";

void test(
	"settlement drains earlier work across branches and the handed-off job's result turn",
	{ timeout: 10_000 },
	async (t) => {
		const { cwd, closeWith } = await workspace(t);
		const parentStarted = Promise.withResolvers<void>();
		const finishParent = Promise.withResolvers<void>();
		const reportStarted = Promise.withResolvers<void>();
		const finishReport = Promise.withResolvers<void>();
		const { harness, root, branches } = await openProbe(cwd, [
			bashCall,
			fauxAssistantMessage("Job handed off."),
			async (request) => {
				assert.equal(request.messages.at(-1)?.content, "Other branch work");
				parentStarted.resolve();
				await finishParent.promise;
				return fauxAssistantMessage("Other branch finished.");
			},
			async (request) => {
				assert.match(String(request.messages.at(-1)?.content), /Bash exited with code 0/);
				reportStarted.resolve();
				await finishReport.promise;
				return fauxAssistantMessage("Job result handled.");
			},
		]);
		closeWith(async () => {
			finishParent.resolve();
			finishReport.resolve();
			await writeFile(join(cwd, "release"), "");
			await harness.close(context);
		});
		const child = await createBranch(root);
		await claim(harness, root.id);
		const job = await branches.submit(
			child.id,
			{ text: "Start Bash", requestId: "job", mode: "followUp" },
			context,
		);
		assert.equal((await job.wait(context)).status, "done");
		await child.waitForIdle(context);
		const earlier = await branches.submit(
			root.id,
			{ text: "Other branch work", requestId: "earlier", mode: "followUp" },
			context,
		);
		await parentStarted.promise;
		await requestSettlement(root, child, [job.id, earlier.id]);
		await acceptLaterPrompt(root, child);
		assert.equal(await advance(harness), "waiting");
		assert.deepEqual(await releaseLaterPrompt(child), { status: "waiting" });
		assert.equal(await harness.commit((tx) => tx.submissionByRequest(child.id, "later"), context), undefined);

		finishParent.resolve();
		assert.equal((await earlier.wait(context)).status, "done");
		await root.waitForIdle(context);
		assert.equal(await advance(harness), "waiting", "both branches are idle, but Bash is still running");
		await writeFile(join(cwd, "release"), "");
		await reportStarted.promise;
		assert.equal(await advance(harness), "waiting", "Bash exited, but its result turn is still running");
		assert.equal((await harness.snapshot(Checkout, context))?.holder, root.id);
		assert.deepEqual(await releaseLaterPrompt(child), { status: "waiting" });
		finishReport.resolve();
		await child.waitForIdle(context);
		assert.equal(await advance(harness), "settled");
		assert.equal((await harness.snapshot(Checkout, context))?.holder, undefined);
		assert.equal(await readFile(join(cwd, "finished"), "utf8"), "finished\n");

		const first = await harness.createConversation({ ownership: { kind: "ownerless" } }, context);
		const second = await harness.createConversation({ ownership: { kind: "ownerless" } }, context);
		const [a, b] = await Promise.all([claim(harness, first.id), claim(harness, second.id)]);
		const winner = a.status === "acquired" ? first.id : second.id;
		assert.equal([a, b].filter((result) => result.status === "acquired").length, 1);
		assert.deepEqual(a.status === "conflict" ? a : b, { status: "conflict", holder: winner });
		assert.deepEqual(await releaseLaterPrompt(child), { status: "conflict", holder: winner });
		assert.deepEqual(await releaseLaterPrompt(child), { status: "absent" });
		assert.equal(await harness.commit((tx) => tx.submissionByRequest(child.id, "later"), context), undefined);
	},
);

void test(
	"a later prompt reacquires the released claim before running when no other session took it",
	{ timeout: 10_000 },
	async (t) => {
		const { cwd, closeWith } = await workspace(t);
		const started = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		const { harness, root, branches } = await openProbe(cwd, [
			async () => {
				started.resolve();
				await finish.promise;
				return fauxAssistantMessage("Earlier finished.");
			},
			async (request) => {
				assert.equal(request.messages.at(-1)?.content, "Later prompt");
				assert.equal((await harness.snapshot(Checkout, context))?.holder, root.id);
				return fauxAssistantMessage("Later finished.");
			},
		]);
		closeWith(async () => {
			finish.resolve();
			await harness.close(context);
		});
		const child = await createBranch(root);
		await claim(harness, root.id);
		const earlier = await branches.submit(
			root.id,
			{ text: "Earlier", requestId: "earlier", mode: "followUp" },
			context,
		);
		await started.promise;
		await requestSettlement(root, child, [earlier.id]);
		await acceptLaterPrompt(root, child);
		assert.deepEqual(await releaseLaterPrompt(child), { status: "waiting" });
		finish.resolve();
		await root.waitForIdle(context);
		assert.equal(await advance(harness), "settled");
		const later = await releaseLaterPrompt(child);
		assert.ok(later.status === "admitted");
		const submitted = await harness.submission(later.id, context);
		assert.ok(submitted);
		assert.equal((await submitted.wait(context)).status, "done");
	},
);

for (const end of ["failure", "Stop"] as const) {
	void test(
		`${end} of an awaited turn cancels settlement without releasing the claim`,
		{ timeout: 10_000 },
		async (t) => {
			const { cwd, closeWith } = await workspace(t);
			const started = Promise.withResolvers<void>();
			const finish = Promise.withResolvers<void>();
			const { harness, root, branches } = await openProbe(cwd, [
				async () => {
					started.resolve();
					await finish.promise;
					return fauxAssistantMessage([], { stopReason: "error", errorMessage: "offline fixture failure" });
				},
			]);
			closeWith(async () => {
				finish.resolve();
				await harness.close(context);
			});
			const child = await createBranch(root);
			await claim(harness, root.id);
			const active = await branches.submit(
				child.id,
				{ text: "Earlier", requestId: "earlier", mode: "followUp" },
				context,
			);
			await started.promise;
			const queued = await branches.submit(
				child.id,
				{ text: "Already queued", requestId: "queued", mode: "followUp" },
				context,
			);
			await requestSettlement(root, child, [active.id, queued.id]);
			assert.equal(await advance(harness), "waiting");
			const stopped = end === "Stop" ? branches.stop(child.id, context) : undefined;
			if (stopped) {
				assert.equal((await queued.wait(context)).status, "unanswered");
			}
			finish.resolve();
			await stopped;
			assert.equal((await active.wait(context)).status, "unanswered");
			assert.equal(await advance(harness), "cancelled");
			assert.equal((await harness.snapshot(Checkout, context))?.holder, root.id);
		},
	);
}

void test(
	"restart retains a claim until the specific interrupted Bash job is acknowledged",
	{ timeout: 15_000 },
	async (t) => {
		const { state, cwd, closeWith } = await workspace(t);
		const worker = fork(new URL("./fixtures/settlement-crash.ts", import.meta.url), [state, cwd], {
			stdio: ["ignore", "ignore", "inherit", "ipc"],
			execArgv: [],
		});
		const exit = once(worker, "exit");
		let closeHarness: (() => Promise<void>) | undefined = undefined;
		closeWith(async () => {
			worker.kill("SIGKILL");
			await exit;
			await closeHarness?.();
		});
		const reached = await Promise.race([
			once(worker, "message").then(([message]: Array<unknown>) => {
				assert.ok(typeof message === "string");
				return message;
			}),
			exit.then(([code, signal]) => assert.fail(`Worker exited before the cutoff: ${code} ${signal}`)),
		]);
		assert.equal(reached, "cutoff-stored");
		assert.equal(await readFile(join(cwd, "launches"), "utf8"), "started\n");
		assert.equal(worker.kill("SIGKILL"), true);
		assert.equal((await exit)[1], "SIGKILL");
		const storage = await openNodeSqliteStorage(join(state, "settlement.sqlite"));
		const { harness, root } = await openProbe(
			cwd,
			[
				(request) => {
					assert.match(String(request.messages.at(-1)?.content), /interrupted by a daemon restart/);
					return fauxAssistantMessage("Interruption reported.");
				},
			],
			storage,
		);
		closeHarness = () => harness.close(context);
		const checkout = await harness.snapshot(Checkout, context);
		const childId = checkout?.settlement?.branches[1];
		assert.ok(childId);
		const child = await harness.conversation(childId, context);
		assert.ok(child);
		const jobs = (await harness.snapshot(BashJobs, child.id, context))?.jobs;
		assert.ok(jobs);
		const [id] = Object.keys(jobs);
		assert.ok(id);
		// The report is submitted atomically with the job status; wait for its turn, not just for idle at startup.
		for (let i = 0; i < 100; i++) {
			const report = await harness.commit(
				(tx) => tx.submissionByRequest(child.id, `nest.bash-report:${id}`),
				context,
			);
			if (report?.status === "done") {
				break;
			}
			await delay(10);
		}
		assert.equal(
			(await harness.commit((tx) => tx.submissionByRequest(child.id, `nest.bash-report:${id}`), context))
				?.status,
			"done",
		);
		await child.waitForIdle(context);
		assert.equal((await harness.snapshot(BashJobs, child.id, context))?.jobs[id]?.state, "interrupted");
		assert.equal(await advance(harness), "exit-unknown");
		assert.equal((await harness.snapshot(Checkout, context))?.holder, root.id);
		assert.deepEqual(await releaseLaterPrompt(child), { status: "waiting" });
		const contender = await harness.createConversation({ ownership: { kind: "ownerless" } }, context);
		assert.deepEqual(await claim(harness, contender.id), { status: "conflict", holder: root.id });
		const bash = new BashJobRuntime(harness);
		assert.equal(await bash.acknowledgeInterrupted(root.id, id, context), undefined);
		assert.equal(await advance(harness), "exit-unknown");

		await assert.rejects(readFile(join(cwd, "finished"), "utf8"), { code: "ENOENT" });
		await writeFile(join(cwd, "release"), "");
		for (let i = 0; i < 100; i++) {
			const finished = await readFile(join(cwd, "finished"), "utf8").catch(() => undefined);
			if (finished === "finished\n") {
				break;
			}
			await delay(10);
		}
		assert.equal(await readFile(join(cwd, "finished"), "utf8"), "finished\n");
		assert.equal(await readFile(join(cwd, "launches"), "utf8"), "started\n");
		const acknowledged = await bash.acknowledgeInterrupted(child.id, id, context);
		assert.ok(acknowledged?.acknowledged);
		assert.deepEqual(await bash.acknowledgeInterrupted(child.id, id, context), acknowledged);
		assert.equal((await harness.snapshot(Checkout, context))?.holder, root.id);
		await harness.close(context);
		const reopened = await openProbe(cwd, [], await openNodeSqliteStorage(join(state, "settlement.sqlite")));
		closeHarness = () => reopened.harness.close(context);
		assert.deepEqual((await new BashJobRuntime(reopened.harness).list(child.id, context))[id], acknowledged);
		assert.equal(await advance(reopened.harness), "settled");
		assert.equal((await reopened.harness.snapshot(Checkout, context))?.holder, undefined);
		assert.deepEqual(await claim(reopened.harness, contender.id), { status: "acquired" });
	},
);

async function workspace(t: TestContext) {
	const state = await mkdtemp(join(tmpdir(), "nest-settlement-"));
	const cwd = join(state, "checkout");
	await mkdir(cwd);
	await writeFile(join(cwd, "keepalive"), "");
	let close: (() => Promise<void>) | undefined;
	t.after(async () => {
		try {
			await close?.();
		} finally {
			await rm(state, { recursive: true, force: true });
		}
	});
	return {
		state,
		cwd,
		closeWith(callback: () => Promise<void>) {
			close = callback;
		},
	};
}
