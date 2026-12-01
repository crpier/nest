// Verify production settlement on registered branches with real Bash handoff and faux models.
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { TestContext } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import type { FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId, Harness } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { BashJobRuntime } from "../src/bash-jobs.ts";
import { heldPromptStatus } from "../src/branch-admission.ts";
import { ClaudeInterruptions } from "../src/branch-claude.ts";
import { latchClaudeInterruption } from "../src/settlement-state.ts";
import { CheckoutClaimConflict } from "../src/checkout-claims.ts";
import { resolveCheckout } from "../src/project.ts";
import { enableProjectClaims } from "../src/project-claim-policy.ts";
import { SessionCatalog } from "../src/session-catalog.ts";
import { SessionSettlement } from "../src/session-settlement.ts";
import { git } from "./fixtures/git.ts";
import { bashCall, openProbe } from "./fixtures/settlement.ts";

void test(
	"settlement awaits both branches and the Bash report before admitting later input",
	{ timeout: 10_000 },
	async (t) => {
		const childStarted = Promise.withResolvers<void>();
		const finishChildRequest = Promise.withResolvers<void>();
		const reportStarted = Promise.withResolvers<void>();
		const finishReport = Promise.withResolvers<void>();
		t.after(() => {
			finishChildRequest.resolve();
			finishReport.resolve();
		});
		const { harness, branches, first, second, child, cwd, settlement } = await workspace(t, [
			async () => {
				childStarted.resolve();
				await finishChildRequest.promise;
				return bashCall;
			},
			(request) => {
				assert.equal(request.messages.at(-1)?.content, "Earlier root input");
				return fauxAssistantMessage("Earlier root done.");
			},
			fauxAssistantMessage("Bash handed off."),
			async (request) => {
				assert.match(String(request.messages.at(-1)?.content), /Bash job \d+/);
				reportStarted.resolve();
				await finishReport.promise;
				return fauxAssistantMessage("Job report handled.");
			},
			(request) => {
				assert.equal(request.messages.at(-1)?.content, "Later input");
				return fauxAssistantMessage("Later done.");
			},
		]);
		const earlier = await branches.submit(child, prompt("Start Bash"), context);
		await childStarted.promise;
		const rootTurn = await branches.submit(first, prompt("Earlier root input"), context);
		assert.deepEqual(await settlement.request(child, "settle", context), { status: "waiting" });
		const later = await branches.admitPrompt(child, prompt("Later input"), context);
		assert.equal(later.kind, "held");
		assert.deepEqual(await heldPromptStatus(harness, child, "Later input", context), { status: "queued" });
		assert.equal((await rootTurn.wait(context)).status, "done");
		finishChildRequest.resolve();
		assert.equal((await earlier.wait(context)).status, "done");
		await assert.rejects(branches.submit(second, prompt("Contender"), context), CheckoutClaimConflict);
		await writeFile(join(cwd, "release"), "");
		await reportStarted.promise;
		assert.deepEqual(await settlement.status(first, "settle", context), { status: "waiting" });
		assert.deepEqual(await heldPromptStatus(harness, child, "Later input", context), { status: "queued" });
		finishReport.resolve();
		await waitForSettlement(harness, first);
		assert.deepEqual(await settlement.status(child, "settle", context), { status: "settled" });
		const admitted = await branches.submit(child, prompt("Later input"), context);
		assert.equal((await admitted.wait(context)).status, "done");
		await assert.rejects(branches.submit(second, prompt("Contender"), context), CheckoutClaimConflict);
	},
);

void test(
	"an idle settlement releases the claim, and retrying its receipt does not release a new claim",
	{ timeout: 10_000 },
	async (t) => {
		const { harness, branches, first, second, settlement } = await workspace(t, [
			fauxAssistantMessage("First completed."),
			fauxAssistantMessage("Second completed."),
		]);
		assert.equal(
			(await (await branches.submit(first, prompt("First"), context)).wait(context)).status,
			"done",
		);
		await settlement.request(first, "idle", context);
		await waitForSettlement(harness, first);
		assert.deepEqual(await settlement.status(first, "idle", context), { status: "settled" });
		assert.equal(
			(await (await branches.submit(second, prompt("Second"), context)).wait(context)).status,
			"done",
		);
		assert.deepEqual(await settlement.request(first, "idle", context), { status: "settled" });
		await assert.rejects(branches.submit(first, prompt("New"), context), CheckoutClaimConflict);
	},
);

void test(
	"a merge-back accepted before settlement reaches the parent before a held parent prompt",
	{ timeout: 10_000 },
	async (t) => {
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		t.after(() => release.resolve());
		const { harness, branches, first, child, settlement } = await workspace(t, [
			async () => {
				started.resolve();
				await release.promise;
				return fauxAssistantMessage("Child result.");
			},
			(request) => {
				assert.match(JSON.stringify(request.messages), /Child result/);
				return fauxAssistantMessage("Before-cutoff summary.");
			},
			(request) => {
				assert.match(JSON.stringify(request.messages), /Before-cutoff summary/);
				assert.equal(request.messages.at(-1)?.content, "Later parent input");
				return fauxAssistantMessage("Parent done.");
			},
		]);
		await branches.submit(child, prompt("Child work"), context);
		await started.promise;
		await branches.requestMergeBack(child, "before", context);
		await settlement.request(first, "merge", context);
		assert.equal((await branches.admitPrompt(first, prompt("Later parent input"), context)).kind, "held");
		const placed = branches.submit(first, prompt("Later parent input"), context);
		release.resolve();
		assert.equal((await (await placed).wait(context)).status, "done");
		await waitForSettlement(harness, first);
		assert.deepEqual(await settlement.status(first, "merge", context), { status: "settled" });
		assert.equal((await branches.mergeBackStatus(child, "before", context))?.status, "delivered");
	},
);

for (const reason of ["stopped", "turn-failed"] as const) {
	void test(
		`settlement retains the claim after an awaited branch is ${reason}`,
		{ timeout: 10_000 },
		async (t) => {
			const started = Promise.withResolvers<void>();
			const finish = Promise.withResolvers<void>();
			t.after(() => finish.resolve());
			const { harness, branches, first, second, child, settlement } = await workspace(t, [
				async () => {
					started.resolve();
					await finish.promise;
					return fauxAssistantMessage("runtime failure", { stopReason: "error" });
				},
			]);
			const earlier = await branches.submit(child, prompt("Earlier"), context);
			await started.promise;
			await settlement.request(first, "awaited", context);
			if (reason === "stopped") {
				const stopping = branches.stop(child, context);
				await waitForSettlement(harness, first);
				finish.resolve();
				await stopping;
			} else {
				finish.resolve();
				await waitForSettlement(harness, first);
			}
			assert.equal((await earlier.wait(context)).status, "unanswered");
			assert.deepEqual(await settlement.status(first, "awaited", context), { status: "cancelled", reason });
			await assert.rejects(branches.submit(second, prompt("Contend"), context), CheckoutClaimConflict);
		},
	);
}

void test(
	"a later Claude interruption does not mask an earlier native turn's failure",
	{ timeout: 10_000 },
	async (t) => {
		const started = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		t.after(() => finish.resolve());
		const { harness, branches, first, second, child, settlement } = await workspace(t, [
			async () => {
				started.resolve();
				await finish.promise;
				return fauxAssistantMessage("Native failure", { stopReason: "error" });
			},
			fauxAssistantMessage("Later work resumed."),
		]);
		const earlier = await branches.submit(child, prompt("Earlier"), context);
		await started.promise;
		await settlement.request(first, "awaited", context);
		assert.equal((await branches.admitPrompt(first, prompt("Later"), context)).kind, "held");
		await harness.commit(async (tx) => {
			(await tx.doc(ClaudeInterruptions, first)).requests.push("lost");
			await latchClaudeInterruption(tx, first, "lost");
		}, context);
		finish.resolve();
		assert.equal((await earlier.wait(context)).status, "unanswered");
		await waitForSettlement(harness, first);
		assert.deepEqual(await settlement.status(first, "awaited", context), {
			status: "cancelled",
			reason: "turn-failed",
		});
		const later = await branches.submit(first, prompt("Later"), context);
		assert.equal((await later.wait(context)).status, "done");
		await assert.rejects(branches.submit(second, prompt("Contend"), context), CheckoutClaimConflict);
		await settlement.request(first, "next", context);
		await waitForSettlement(harness, first);
		assert.deepEqual(await settlement.status(first, "next", context), {
			status: "claude-interrupted",
			branch: first,
			handoff: "lost",
		});
	},
);

void test(
	"a recovered cutoff retains the claim until the specific Bash job is acknowledged and retried",
	{ timeout: 15_000 },
	async (t) => {
		const cwd = await mkdtemp(join(tmpdir(), "nest-settlement-crash-"));
		await writeFile(join(cwd, "keepalive"), "");
		await git(cwd, "init", "-q");
		const database = join(cwd, "test.sqlite");
		const worker = fork(new URL("./fixtures/session-settlement-crash.ts", import.meta.url), [cwd, database], {
			stdio: ["ignore", "ignore", "inherit", "ipc"],
			execArgv: [],
		});
		const exit = once(worker, "exit");
		let harnessToClose: Harness | undefined = undefined;
		t.after(async () => {
			worker.kill("SIGKILL");
			await exit;
			await writeFile(join(cwd, "release"), "");
			await harnessToClose?.close(context);
			await rm(cwd, { recursive: true, force: true });
		});
		await Promise.race([
			once(worker, "message"),
			exit.then(() => assert.fail("Settlement worker exited before cutoff")),
		]);
		assert.equal(worker.kill("SIGKILL"), true);
		assert.equal((await exit)[1], "SIGKILL");
		const { harness, branches } = await openProbe(
			cwd,
			[
				(request) => {
					assert.match(String(request.messages.at(-1)?.content), /interrupted by a daemon restart/);
					return fauxAssistantMessage("Noted the interruption.");
				},
				(request) => {
					assert.equal(request.messages.at(-1)?.content, "Later");
					return fauxAssistantMessage("Resumed.");
				},
			],
			await openNodeSqliteStorage(database),
		);
		harnessToClose = harness;
		const location = await resolveCheckout(cwd);
		const [first, second] = await new SessionCatalog(harness).projectSessions(location.project, context);
		assert.ok(first && second);
		const settlement = new SessionSettlement(harness);
		await waitForSettlement(harness, first.id);
		const blocked = await settlement.status(first.id, "crash", context);
		assert.ok(blocked?.status === "interrupted");
		assert.deepEqual(await settlement.request(first.id, "crash", context), blocked);
		assert.deepEqual(await settlement.inspect(second.id, context), {
			session: second.id,
			checkout: location.checkout,
			holder: first.id,
			removal: null,
			settlement: null,
		});
		assert.deepEqual((await settlement.inspect(first.id, context)).settlement, {
			requestId: "crash",
			...blocked,
		});
		assert.deepEqual(await heldPromptStatus(harness, first.id, "later", context), { status: "queued" });
		await assert.rejects(branches.submit(second.id, prompt("Contend"), context), CheckoutClaimConflict);
		await assert.rejects(readFile(join(cwd, "finished"), "utf8"), { code: "ENOENT" });
		await writeFile(join(cwd, "release"), "");
		let finished: string | undefined;
		for (let i = 0; i < 100 && finished === undefined; i++) {
			finished = await readFile(join(cwd, "finished"), "utf8").catch(() => undefined);
			if (!finished) {
				await delay(10);
			}
		}
		assert.equal(finished, "finished\n");
		const job = await new BashJobRuntime(harness).acknowledgeInterrupted(
			blocked.branch,
			blocked.job,
			context,
		);
		assert.ok(job?.acknowledged);
		assert.deepEqual(await settlement.status(first.id, "crash", context), blocked);
		assert.deepEqual(await settlement.request(first.id, "crash", context), { status: "waiting" });
		await waitForSettlement(harness, first.id);
		assert.deepEqual(await settlement.status(first.id, "crash", context), { status: "settled" });
		const later = await branches.submit(first.id, { ...prompt("Later"), requestId: "later" }, context);
		assert.equal((await later.wait(context)).status, "done");
	},
);

function prompt(text: string) {
	return { text, requestId: text, mode: "followUp" } as const;
}

async function workspace(t: TestContext, responses: Array<FauxResponseStep>) {
	const cwd = await mkdtemp(join(tmpdir(), "nest-session-settlement-"));
	const { harness, branches } = await openProbe(cwd, responses);
	t.after(async () => {
		await writeFile(join(cwd, "release"), "");
		await harness.close(context);
		await rm(cwd, { recursive: true, force: true });
	});
	await git(cwd, "init", "-q");
	await writeFile(join(cwd, "keepalive"), "");
	const location = await resolveCheckout(cwd);
	const catalog = new SessionCatalog(harness);
	const agent = { model: { provider: "faux", modelId: "faux-1" } };
	const { id: first } = await catalog.createProjectSession(location, agent, context);
	const { id: second } = await catalog.createProjectSession(location, agent, context);
	const child = await branches.forkStart(first, { id: "child" }, context);
	assert.ok(child.status === "forked");
	assert.deepEqual(await enableProjectClaims(harness, location.project, context), { status: "enabled" });
	return {
		cwd,
		harness,
		branches,
		first,
		second,
		child: child.branch,
		settlement: new SessionSettlement(harness),
	};
}

async function waitForSettlement(harness: Harness, session: ConversationId) {
	const { items } = await harness.commit(
		(tx) => tx.scanTasks({ conversationId: session, kind: "nest.settle-session", order: "descending" }, 1),
		context,
	);
	assert.ok(items[0]);
	const task = await harness.waitForTask(items[0].id, context);
	assert.equal(task.state.outcome.status, "completed", JSON.stringify(task.state.outcome));
}
