// Verify generated merge-back summaries use the ordered source boundary and the last delivered range.
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import type { BranchRuntime } from "../src/branch-runtime.ts";
import type { ConversationId } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { openAdmission, waitForAdmissionTask } from "./fixtures/branch-admission.ts";

void test(
	"source merge-back takes the tip at execution and later merges start at the delivered watermark",
	{ timeout: 10_000 },
	async (t) => {
		const parentBusy = Promise.withResolvers<void>();
		const childBusy = Promise.withResolvers<void>();
		const releaseParent = Promise.withResolvers<void>();
		const releaseChild = Promise.withResolvers<void>();
		let summaries = 0;
		const { harness, parent, branches } = await openAdmission([
			async () => {
				parentBusy.resolve();
				await releaseParent.promise;
				return fauxAssistantMessage("Parent answer.");
			},
			async () => {
				childBusy.resolve();
				await releaseChild.promise;
				return fauxAssistantMessage("First child answer.");
			},
			(request) => {
				summaries++;
				assert.ok(
					request.messages.every((message) => message.role !== "system" || !message.toolsAdded?.length),
				);
				assert.match(JSON.stringify(request.messages), /First child answer/);
				assert.doesNotMatch(JSON.stringify(request.messages), /Later child input|Parent answer|fork history/);
				return fauxAssistantMessage("First generated summary.");
			},
			(request) => {
				assert.equal(request.messages.at(-1)?.content, "Later child input");
				assert.doesNotMatch(JSON.stringify(request.messages), /First generated summary/);
				return fauxAssistantMessage("Second child answer.");
			},
			(request) => {
				summaries++;
				assert.match(JSON.stringify(request.messages), /Second child answer/);
				assert.doesNotMatch(JSON.stringify(request.messages), /First child answer/);
				return fauxAssistantMessage("Second generated summary.");
			},
		]);
		t.after(async () => {
			releaseParent.resolve();
			releaseChild.resolve();
			await harness.close(context);
		});
		const point = await parent.commit(
			(tx) =>
				tx.appendEntry(parent.id, {
					kind: "fixture.fork-point",
					model: [{ role: "user", content: "fork history", timestamp: 1 }],
				}),
			context,
		);
		const child = await parent.fork(point.id, { ownership: { kind: "ownerless" } }, context);
		await branches.submit(parent.id, input("Parent already running"), context);
		await parentBusy.promise;
		await branches.submit(child.id, input("First child input"), context);
		await childBusy.promise;
		assert.deepEqual(await branches.requestMergeBack(child.id, "first", context), { status: "queued" });
		assert.deepEqual(await branches.requestMergeBack(child.id, "first", context), { status: "queued" });
		assert.equal((await branches.admitPrompt(child.id, input("Later child input"), context)).kind, "held");
		releaseChild.resolve();
		await waitForAdmissionTask(harness, child.id);
		const later = await branches.submit(child.id, input("Later child input"), context);
		assert.equal((await later.wait(context)).status, "done");
		assert.equal(summaries, 1);
		assert.deepEqual(await branches.requestMergeBack(child.id, "second", context), { status: "queued" });
		releaseParent.resolve();
		await waitForDelivery(branches, child.id, "first", t.signal);
		await waitForDelivery(branches, child.id, "second", t.signal);
		assert.equal(summaries, 2);
		assert.equal((await branches.requestMergeBack(child.id, "first", context)).status, "delivered");
		await branches.requestMergeBack(child.id, "empty", context);
		await waitForAdmissionTask(harness, child.id);
		assert.deepEqual(await branches.mergeBackStatus(child.id, "empty", context), { status: "empty" });
		const transcript = await parent.entries({}, 20, undefined, context);
		assert.equal(transcript.items.filter((entry) => entry.kind === "nest.merge-back").length, 2);
	},
);

void test(
	"cancelling an in-progress summary releases later source input and does not advance the watermark",
	{ timeout: 10_000 },
	async (t) => {
		const started = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		const { harness, parent, branches } = await openAdmission([
			async () => {
				started.resolve();
				await finish.promise;
				return fauxAssistantMessage("Must not be delivered.");
			},
			fauxAssistantMessage("More child work."),
			(request) => {
				assert.match(JSON.stringify(request.messages), /First child work/);
				assert.match(JSON.stringify(request.messages), /More child work/);
				return fauxAssistantMessage("Generated on retry.");
			},
		]);
		t.after(async () => {
			finish.resolve();
			await harness.close(context);
		});
		const point = await parent.commit(
			(tx) => tx.appendEntry(parent.id, { kind: "fixture.fork-point" }),
			context,
		);
		const child = await parent.fork(point.id, { ownership: { kind: "ownerless" } }, context);
		await child.commit(
			(tx) =>
				tx.appendEntry(child.id, {
					kind: "fixture.child-work",
					model: [{ role: "user", content: "First child work", timestamp: 1 }],
				}),
			context,
		);
		await branches.requestMergeBack(child.id, "cancel", context);
		await started.promise;
		assert.equal((await branches.admitPrompt(child.id, input("Do more work"), context)).kind, "held");
		assert.deepEqual(await branches.cancelMergeBack(child.id, "cancel", context), {
			status: "cancelled",
			reason: "requested",
		});
		const later = await branches.submit(child.id, input("Do more work"), context);
		assert.equal((await later.wait(context)).status, "done");
		finish.resolve();
		await branches.requestMergeBack(child.id, "retry", context);
		await waitForDelivery(branches, child.id, "retry", t.signal);
		const transcript = await parent.entries({}, 20, undefined, context);
		assert.doesNotMatch(JSON.stringify(transcript.items), /Must not be delivered/);
		assert.match(JSON.stringify(transcript.items), /Generated on retry/);
	},
);

void test(
	"model failure and cancelled parent delivery leave the source range available",
	{ timeout: 10_000 },
	async (t) => {
		const parentBusy = Promise.withResolvers<void>();
		const releaseParent = Promise.withResolvers<void>();
		const { harness, parent, branches } = await openAdmission([
			async () => {
				parentBusy.resolve();
				await releaseParent.promise;
				return fauxAssistantMessage("Parent answer.");
			},
			fauxAssistantMessage("Incomplete summary.", { stopReason: "length" }),
			fauxAssistantMessage("Cancelled at receiver."),
			(request) => {
				assert.match(JSON.stringify(request.messages), /First child work/);
				return fauxAssistantMessage("Delivered after retry.");
			},
		]);
		t.after(async () => {
			releaseParent.resolve();
			await harness.close(context);
		});
		const point = await parent.commit(
			(tx) => tx.appendEntry(parent.id, { kind: "fixture.fork-point" }),
			context,
		);
		const child = await parent.fork(point.id, { ownership: { kind: "ownerless" } }, context);
		await child.commit(
			(tx) =>
				tx.appendEntry(child.id, {
					kind: "fixture.child-work",
					model: [{ role: "user", content: "First child work", timestamp: 1 }],
				}),
			context,
		);
		await branches.submit(parent.id, input("Parent already running"), context);
		await parentBusy.promise;
		await branches.requestMergeBack(child.id, "fail", context);
		await waitForAdmissionTask(harness, child.id);
		assert.deepEqual(await branches.mergeBackStatus(child.id, "fail", context), {
			status: "failed",
			reason: "summary-failed",
		});
		await branches.requestMergeBack(child.id, "cancel-parent", context);
		await waitForAdmissionTask(harness, child.id);
		assert.deepEqual(await branches.cancelMergeBack(child.id, "cancel-parent", context), {
			status: "cancelled",
			reason: "requested",
		});
		await branches.requestMergeBack(child.id, "retry", context);
		await waitForAdmissionTask(harness, child.id);
		releaseParent.resolve();
		await waitForDelivery(branches, child.id, "retry", t.signal);
		const transcript = await parent.entries({}, 20, undefined, context);
		const deliveries = transcript.items.filter((entry) => entry.kind === "nest.merge-back");
		assert.equal(deliveries.length, 1);
		assert.match(JSON.stringify(deliveries[0]?.model), /Delivered after retry/);
	},
);

for (const position of ["before SQLite", "after SQLite"] as const) {
	void test(
		`restart ${position} on generated summary transfer delivers once`,
		{ timeout: 10_000 },
		async (t) => {
			const directory = await mkdtemp(join(tmpdir(), "nest-source-"));
			t.after(() => rm(directory, { recursive: true, force: true }));
			const worker = fork(
				new URL("./fixtures/source-merge-crash.ts", import.meta.url),
				[directory, position],
				{
					stdio: ["ignore", "ignore", "inherit", "ipc"],
					execArgv: [],
				},
			);
			const exited = once(worker, "exit");
			try {
				const reached = once(worker, "message", { signal: t.signal });
				assert.equal((await Promise.race([reached, exited]))[0], "commit-reached");
			} finally {
				worker.kill("SIGKILL");
				await exited;
			}
			assert.deepEqual(await exited, [null, "SIGKILL"]);
			let calls = 0;
			const store = await openNodeSqliteStorage(join(directory, "source.sqlite"));
			const { harness, parent, branches } = await openAdmission(
				[
					(request) => {
						calls++;
						assert.match(JSON.stringify(request.messages), /Pinned child work/);
						return fauxAssistantMessage("Generated after restart.");
					},
				],
				store,
			);
			try {
				const conversations = await harness.commit((tx) => tx.scanConversations({}, 10), context);
				const child = conversations.items.find((record) => record.parent?.conversationId === parent.id);
				assert.ok(child);
				await waitForDelivery(branches, child.id, "restart", t.signal);
				assert.equal((await branches.requestMergeBack(child.id, "restart", context)).status, "delivered");
				const transcript = await parent.entries({}, 10, undefined, context);
				const entries = transcript.items.filter((entry) => entry.kind === "nest.merge-back");
				assert.equal(entries.length, 1);
				assert.match(
					JSON.stringify(entries[0]?.model),
					position === "before SQLite" ? /Generated after restart/ : /Generated before restart/,
				);
				assert.equal(calls, position === "before SQLite" ? 1 : 0);
			} finally {
				await harness.close(context);
			}
		},
	);
}

async function waitForDelivery(
	branches: BranchRuntime,
	source: ConversationId,
	id: string,
	signal: AbortSignal,
) {
	for (;;) {
		const result = await branches.mergeBackStatus(source, id, context);
		if (result?.status === "delivered") {
			return result;
		}
		assert.deepEqual(result, { status: "queued" });
		await delay(5, undefined, { signal });
	}
}

function input(text: string) {
	return { text, requestId: text, mode: "followUp" } as const;
}
