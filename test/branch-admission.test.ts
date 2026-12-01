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
import type { Conversation } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import type { BranchPrompt } from "../src/branch-admission.ts";
import { openAdmission, sourceBranch, waitForAdmissionTask } from "./fixtures/branch-admission.ts";

function input(text: string): BranchPrompt {
	return { text, requestId: text, mode: "followUp" };
}

void test(
	"automatic admission orders B, first summary, C, second summary, D",
	{ timeout: 10_000 },
	async (t) => {
		const seen: Array<string> = [];
		const { harness, parent, branches, source, delivery, release, b } = await start(t, [
			(request) => {
				seen.push("B");
				assert.equal(request.messages.at(-1)?.content, "B");
				assert.doesNotMatch(JSON.stringify(request.messages), /merge finding/);
				return fauxAssistantMessage("B done.");
			},
			(request) => {
				seen.push("C");
				assert.equal(request.messages.at(-1)?.content, "C");
				assert.match(JSON.stringify(request.messages), /First merge finding/);
				assert.doesNotMatch(JSON.stringify(request.messages), /Second merge finding/);
				return fauxAssistantMessage("C done.");
			},
			(request) => {
				seen.push("D");
				assert.equal(request.messages.at(-1)?.content, "D");
				assert.match(JSON.stringify(request.messages), /First merge finding/);
				assert.match(JSON.stringify(request.messages), /Second merge finding/);
				return fauxAssistantMessage("D done.");
			},
		]);
		const receipt = await branches.admitPrompt(parent.id, input("C"), context);
		assert.deepEqual(receipt, { kind: "held", target: parent.id, requestId: "C" });
		const next = (await source.commit((tx) => tx.appendEntry(source.id, { kind: "fixture.next" }), context))
			.id;
		const second = { id: "second", from: delivery.through, through: next, summary: "Second merge finding." };
		await branches.deliverMergeBack(source.id, second, context);
		assert.equal((await branches.admitPrompt(parent.id, input("D"), context)).kind, "held");
		assert.deepEqual(await branches.heldPromptStatus(parent.id, "C", context), { status: "queued" });
		assert.equal(await harness.commit((tx) => tx.submissionByRequest(parent.id, "C"), context), undefined);
		assert.equal((await b.status(context)).status, "queued");
		const d = branches.submit(parent.id, input("D"), context);
		release();
		const outcome = await (await d).wait(context);
		assert.equal(outcome.status, "done", JSON.stringify(outcome));
		assert.deepEqual(seen, ["B", "C", "D"]);
		assert.deepEqual(await branches.admitPrompt(parent.id, input("C"), context), receipt);
		const deliveries = await summaries(parent);
		assert.equal(deliveries.length, 2);
		assert.deepEqual(await branches.deliverMergeBack(source.id, delivery, context), {
			status: "delivered",
			entry: deliveries[1].id,
		});
		assert.deepEqual(await branches.mergeBackStatus(source.id, second.id, context), {
			status: "delivered",
			entry: deliveries[0].id,
		});
	},
);

void test(
	"idle delivery is passive and a stale range cannot overwrite its watermark",
	{ timeout: 10_000 },
	async (t) => {
		let requests = 0;
		const { harness, parent, branches } = await openAdmission([
			() => {
				requests++;
				return fauxAssistantMessage("Unexpected turn");
			},
		]);
		t.after(() => harness.close(context));
		const { source, delivery } = await sourceBranch(parent);
		await branches.deliverMergeBack(source.id, delivery, context);
		await waitForAdmissionTask(harness, parent.id);
		const outcome = await branches.mergeBackStatus(source.id, delivery.id, context);
		assert.equal(outcome?.status, "delivered");
		await branches.deliverMergeBack(source.id, { ...delivery, id: "stale" }, context);
		await waitForAdmissionTask(harness, parent.id);
		assert.deepEqual(await branches.mergeBackStatus(source.id, "stale", context), {
			status: "cancelled",
			reason: "stale-range",
		});
		assert.equal((await summaries(parent)).length, 1);
		assert.deepEqual(await summaries(source), []);
		assert.equal(requests, 0);
	},
);

void test(
	"individual cancellation does not discard neighboring queued work",
	{ timeout: 10_000 },
	async (t) => {
		const { harness, parent, branches, source, delivery, release, b } = await start(t, [
			(request) => {
				assert.equal(request.messages.at(-1)?.content, "D");
				assert.match(JSON.stringify(request.messages), /First merge finding/);
				return fauxAssistantMessage("D done.");
			},
		]);
		const cancelled = { status: "cancelled", reason: "requested" };
		assert.equal(await b.abort(context), "aborted");
		await branches.admitPrompt(parent.id, input("C"), context);
		await branches.deliverMergeBack(source.id, { ...delivery, id: "cancelled" }, context);
		await branches.admitPrompt(parent.id, input("D"), context);
		assert.deepEqual(await branches.cancelHeldPrompt(parent.id, "C", context), cancelled);
		assert.deepEqual(await branches.cancelMergeBack(source.id, "cancelled", context), cancelled);
		release();
		await waitForAdmissionTask(harness, parent.id);
		assert.equal(
			(await (await branches.submit(parent.id, input("D"), context)).wait(context)).status,
			"done",
		);
		assert.equal((await summaries(parent)).length, 1);
		assert.deepEqual(await branches.heldPromptStatus(parent.id, "C", context), cancelled);
	},
);

for (const reason of ["stopped", "preceding-turn-failed"] as const) {
	void test(`${reason} cancels pending delivery and held prompts`, { timeout: 10_000 }, async (t) => {
		const { harness, parent, branches, source, delivery, release, b } = await start(t, [
			fauxAssistantMessage([], { stopReason: "error", errorMessage: "B failed" }),
		]);
		assert.equal((await branches.admitPrompt(parent.id, input("C"), context)).kind, "held");
		const stop = reason === "stopped" ? branches.stop(parent.id, context) : undefined;
		if (stop) {
			assert.equal((await b.wait(context)).status, "unanswered");
		}
		release();
		await stop;
		await waitForAdmissionTask(harness, parent.id);
		assert.deepEqual(await branches.mergeBackStatus(source.id, delivery.id, context), {
			status: "cancelled",
			reason,
		});
		assert.deepEqual(await branches.heldPromptStatus(parent.id, "C", context), {
			status: "cancelled",
			reason,
		});
		assert.deepEqual(await summaries(parent), []);
		assert.equal(await harness.commit((tx) => tx.submissionByRequest(parent.id, "C"), context), undefined);
	});
}

const crashPoints = [
	["append", "before SQLite"],
	["append", "after SQLite"],
	["transfer", "before SQLite"],
	["transfer", "after SQLite"],
] as const;
for (const [boundary, position] of crashPoints) {
	void test(
		`restart ${position} on ${boundary} recovers the summary and automatically admits C once`,
		{ timeout: 15_000 },
		async (t) => {
			const directory = await mkdtemp(join(tmpdir(), "nest-admission-"));
			const worker = fork(
				new URL("./fixtures/branch-admission-crash.ts", import.meta.url),
				[directory, boundary, position],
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
			assert.equal(
				await Promise.race([
					once(worker, "message").then(([message]: Array<unknown>) => {
						assert.ok(typeof message === "string");
						return message;
					}),
					exit.then(([code, signal]) => assert.fail(`Writer exited before commit: ${code} ${signal}`)),
				]),
				"commit-reached",
			);
			assert.equal(worker.kill("SIGKILL"), true);
			assert.equal((await exit)[1], "SIGKILL");

			let calls = 0;
			const { harness, parent, branches } = await openAdmission(
				[
					(request) => {
						calls++;
						assert.equal(request.messages.at(-1)?.content, "C");
						assert.equal(
							request.messages.filter(
								(message) => message.content === "Merge-back summary (context):\nFirst merge finding.",
							).length,
							1,
						);
						return fauxAssistantMessage("C recovered.");
					},
				],
				await openNodeSqliteStorage(join(directory, "admission.sqlite")),
			);
			closeHarness = () => harness.close(context);
			await waitForAdmissionTask(harness, parent.id);
			const c = await branches.heldPromptStatus(parent.id, "C", context);
			assert.ok(c?.status === "admitted");
			const submission = await harness.submission(c.id, context);
			assert.ok(submission);
			const outcome = await submission.wait(context);
			assert.equal(outcome.status, "done", JSON.stringify(outcome));
			assert.equal((await summaries(parent)).length, 1);
			assert.equal(calls, 1);
		},
	);
}

async function start(t: TestContext, following: Array<FauxResponseStep>) {
	const started = Promise.withResolvers<void>();
	const finish = Promise.withResolvers<void>();
	const state = await openAdmission([
		async () => {
			started.resolve();
			await finish.promise;
			return fauxAssistantMessage("A done.");
		},
		...following,
	]);
	const { harness, parent, branches } = state;
	t.after(async () => {
		finish.resolve();
		await harness.close(context);
	});
	const { source, delivery } = await sourceBranch(parent);
	await branches.submit(parent.id, input("A"), context);
	await started.promise;
	const b = await branches.submit(parent.id, input("B"), context);
	assert.deepEqual(await branches.deliverMergeBack(source.id, delivery, context), { status: "queued" });
	return { ...state, source, delivery, b, release: finish.resolve };
}

async function summaries(parent: Conversation) {
	const { items } = await parent.entries({}, 30, undefined, context);
	return items.filter((entry) => entry.kind === "nest.merge-back");
}
