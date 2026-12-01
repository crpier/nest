import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { TestContext } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import type { FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import type { Conversation, Harness } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import {
	acceptLaterPrompt,
	acceptSummary,
	createSource,
	Delivery,
	openProbe,
	reconcileFailedPredecessor,
	releaseLaterPrompt,
	summaryKind,
	summaryText,
	Watermark,
} from "./fixtures/merge-delivery.ts";

void test(
	"receiver delivers a prepared summary after an earlier queued prompt without starting a turn",
	{ timeout: 10_000 },
	async (t) => {
		const seen: Array<string> = [];
		const { harness, parent, source, b, release } = await start(t, [
			(request) => {
				seen.push("B");
				assert.equal(request.messages.at(-1)?.content, "B");
				assert.ok(!request.messages.some((message) => message.content === summaryText));
				return fauxAssistantMessage("B answered.");
			},
			(request) => {
				seen.push("C");
				assert.equal(request.messages.at(-1)?.content, "C");
				assert.ok(request.messages.some((message) => message.content === summaryText));
				return fauxAssistantMessage("C answered.");
			},
		]);
		assert.equal((await b.status(context)).status, "queued");
		assert.equal(await releaseLaterPrompt(parent), undefined);
		assert.equal(await harness.commit((tx) => tx.submissionByRequest(parent.id, "C"), context), undefined);
		release();
		const earlier = await b.wait(context);
		assert.ok(earlier.status === "done" && earlier.type === "input");
		await parent.waitForIdle(context);
		const delivered = await checkDelivery(harness, parent);
		assert.equal(delivered.source, source.id);
		assert.deepEqual(seen, ["B"]);
		const c = await releaseLaterPrompt(parent);
		assert.ok(c);
		const submission = await harness.submission(c, context);
		assert.ok(submission);
		const after = await submission.wait(context);
		assert.ok(after.status === "done" && after.type === "input", JSON.stringify(after));
		assert.deepEqual(seen, ["B", "C"]);
		const { items } = await parent.entries({}, 30, undefined, context);
		assert.ok(delivered.outcome.status === "delivered");
		const ids = items.map((entry) => entry.id);
		assert.ok(ids.indexOf(earlier.answer) > ids.indexOf(delivered.outcome.entry));
		assert.ok(ids.indexOf(delivered.outcome.entry) > ids.indexOf(after.entry));
	},
);

for (const end of ["failure", "Stop"] as const) {
	void test(
		`${end} before delivery leaves no summary and no advanced watermark`,
		{ timeout: 10_000 },
		async (t) => {
			const { harness, parent, source, branches, b, release } = await start(t, [
				fauxAssistantMessage([], { stopReason: "error", errorMessage: "B failed offline" }),
			]);
			const stopped = end === "Stop" ? branches.stop(parent.id, context) : undefined;
			if (!stopped) {
				release();
			}
			assert.equal((await b.wait(context)).status, "unanswered");
			// Stop withdraws B before waiting for the in-flight provider call to return.
			release();
			await stopped;
			await parent.waitForIdle(context);
			await reconcileFailedPredecessor(parent);
			assert.equal((await harness.snapshot(Delivery, parent.id, context))?.item?.outcome.status, "cancelled");
			assert.equal((await harness.snapshot(Watermark, source.id, context))?.through, undefined);
			assert.equal(await releaseLaterPrompt(parent), undefined);
			assert.ok(
				!(await parent.entries({}, 30, undefined, context)).items.some((entry) => entry.kind === summaryKind),
			);
		},
	);
}

for (const position of ["before SQLite", "after SQLite"] as const) {
	void test(
		`worker kill ${position} recovers one summary, one watermark and the later prompt`,
		{ timeout: 15_000 },
		async (t) => {
			const directory = await mkdtemp(join(tmpdir(), "nest-merge-delivery-"));
			const worker = fork(
				new URL("./fixtures/merge-delivery-crash.ts", import.meta.url),
				[directory, position],
				{
					stdio: ["ignore", "ignore", "inherit", "ipc"],
					execArgv: [],
				},
			);
			const exit = once(worker, "exit");
			let closeHarness: (() => Promise<void>) | undefined = undefined;
			t.after(async () => {
				worker.kill("SIGKILL");
				await exit;
				await closeHarness?.();
				await rm(directory, { recursive: true, force: true });
			});
			const reached = await Promise.race([
				once(worker, "message").then(([message]: Array<unknown>) => {
					assert.ok(typeof message === "string");
					return message;
				}),
				exit.then(([code, signal]) => assert.fail(`Worker exited before delivery: ${code} ${signal}`)),
			]);
			assert.equal(reached, "delivery-commit");
			assert.equal(worker.kill("SIGKILL"), true);
			assert.equal((await exit)[1], "SIGKILL");

			let calls = 0;
			const storage = await openNodeSqliteStorage(join(directory, "merge.sqlite"));
			const { harness, parent } = await openProbe(
				[
					(request) => {
						calls++;
						assert.equal(request.messages.at(-1)?.content, "C");
						assert.equal(request.messages.filter((message) => message.content === summaryText).length, 1);
						return fauxAssistantMessage("C answered after restart.");
					},
				],
				storage,
			);
			closeHarness = () => harness.close(context);
			await parent.waitForIdle(context);
			assert.equal(calls, 0);
			const delivered = await checkDelivery(harness, parent);
			await acceptSummary(parent, delivered.source, delivered.after);
			assert.deepEqual(await checkDelivery(harness, parent), delivered);
			const c = await releaseLaterPrompt(parent);
			assert.ok(c);
			const submission = await harness.submission(c, context);
			assert.ok(submission);
			assert.equal((await submission.wait(context)).status, "done");
			assert.equal(calls, 1);
			assert.equal(await releaseLaterPrompt(parent), undefined);
		},
	);
}

async function checkDelivery(harness: Harness, parent: Conversation) {
	const result = (await harness.snapshot(Delivery, parent.id, context))?.item;
	assert.ok(result?.outcome.status === "delivered");
	const summaries = (await parent.entries({}, 30, undefined, context)).items.filter(
		(entry) => entry.kind === summaryKind,
	);
	assert.deepEqual(
		summaries.map((entry) => entry.id),
		[result.outcome.entry],
	);
	assert.deepEqual(summaries[0]?.data, {
		id: result.id,
		source: result.source,
		from: result.from,
		through: result.through,
	});
	assert.equal((await harness.snapshot(Watermark, result.source, context))?.through, result.through);
	return result;
}

async function start(t: TestContext, following: Array<FauxResponseStep>) {
	const running = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const probe = await openProbe([
		async () => {
			running.resolve();
			await release.promise;
			return fauxAssistantMessage("A answered.");
		},
		...following,
	]);
	const { harness, parent, branches } = probe;
	t.after(async () => {
		release.resolve();
		await harness.close(context);
	});
	const source = await createSource(parent);
	await branches.submit(parent.id, { text: "A", requestId: "A", mode: "followUp" }, context);
	await running.promise;
	const b = await branches.submit(parent.id, { text: "B", requestId: "B", mode: "followUp" }, context);
	await acceptSummary(parent, source.id, b.id);
	await acceptLaterPrompt(parent);
	return { ...probe, source, b, release: release.resolve };
}
