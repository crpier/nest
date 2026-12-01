// Exercise delegation through the real branch admission, catalog, and settlement paths.
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import { AgentDoc } from "@earendil-works/pi-durable";
import type { ConversationId, Harness } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { BashJobRuntime } from "../src/bash-jobs.ts";
import { waitForAdmission } from "../src/branch-admission.ts";
import { Delegate } from "../src/delegate-reports.ts";
import { resolveCheckout } from "../src/project.ts";
import { SessionSettlement } from "../src/session-settlement.ts";
import { openDelegation } from "./fixtures/delegation.ts";
import { git } from "./fixtures/git.ts";
import { bashCall } from "./fixtures/settlement.ts";

void test(
	"delegate uses a fresh history and routes brief, follow-up, and failure results to its spawner",
	{ timeout: 10_000 },
	async (t) => {
		const rootAnswered = Promise.withResolvers<void>();
		const finishFirst = Promise.withResolvers<void>();
		const finishFollowUp = Promise.withResolvers<void>();
		let answered = 0;
		const { harness, branches, cwd, catalog, root, delegation } = await open([
			() => {
				rootAnswered.resolve();
				return fauxAssistantMessage("Parent private history.");
			},
			async (request, _options, _state, model) => {
				assert.equal(model.id, "faux-2");
				assert.equal(request.messages.at(-1)?.content, "Review a small change");
				assert.match(JSON.stringify(request.messages), /Trusted workspace guidance/);
				assert.doesNotMatch(JSON.stringify(request.messages), /Parent private history/);
				await finishFirst.promise;
				return fauxAssistantMessage("Initial finding.");
			},
			(request) => {
				assert.match(String(request.messages.at(-1)?.content), /\[Subagent \d+\] Initial finding\./);
				answered++;
				return fauxAssistantMessage("Initial result received.");
			},
			async (request) => {
				assert.match(JSON.stringify(request.messages), /Initial finding/);
				assert.doesNotMatch(
					JSON.stringify(request.messages),
					/Initial result received|Parent private history/,
				);
				await finishFollowUp.promise;
				return fauxAssistantMessage("No answer", { stopReason: "error" });
			},
			(request) => {
				assert.match(String(request.messages.at(-1)?.content), /Turn ended without an answer/);
				answered++;
				return fauxAssistantMessage("Failure received.");
			},
		]);
		t.after(async () => {
			finishFirst.resolve();
			finishFollowUp.resolve();
			await harness.close(context);
			await rm(cwd, { recursive: true, force: true });
		});
		const original = await branches.submit(root, prompt("Parent input"), context);
		await rootAnswered.promise;
		assert.equal((await original.wait(context)).status, "done");
		const point = (await original.wait(context)).answer;
		assert.ok(point);
		const rootConversation = await harness.conversation(root, context);
		assert.ok(rootConversation);
		await rootConversation.waitForIdle(context);
		const fork = await branches.forkHistorical(root, { id: "spawner", at: point }, context);
		assert.ok(fork.status === "forked");
		const request = {
			id: "review",
			brief: "Review a small change",
			model: { provider: "faux", modelId: "faux-2" },
		};
		const link = await delegation.spawn(fork.branch, request, context);
		assert.deepEqual(await delegation.spawn(fork.branch, request, context), link);
		const tree = await catalog.sessionTree(link.id, context);
		assert.equal(tree?.root, root);
		assert.deepEqual(tree.delegates, [link]);
		assert.equal(tree.branches.length, 1);
		const spawned = await harness.commit((tx) => tx.conversation(link.id), context);
		assert.equal(spawned?.parent, undefined);
		assert.equal((await harness.snapshot(AgentDoc, link.id, context))?.cwd, cwd);
		assert.equal((await harness.commit((tx) => tx.entry(link.at), context))?.conversationId, fork.branch);
		finishFirst.resolve();
		await waitForReports(harness, link.id);
		const parent = await harness.conversation(fork.branch, context);
		assert.ok(parent);
		await parent.waitForIdle(context);
		assert.equal(answered, 1);

		const followUp = await branches.submit(link.id, prompt("Clarify this"), context);
		finishFollowUp.resolve();
		assert.equal((await followUp.wait(context)).status, "unanswered");
		await waitForReports(harness, link.id);
		await parent.waitForIdle(context);
		assert.equal(answered, 2);
	},
);

void test(
	"settlement waits until the spawning branch processes the delegate result",
	{ timeout: 10_000 },
	async (t) => {
		const finishChild = Promise.withResolvers<void>();
		const startedParent = Promise.withResolvers<void>();
		const finishParent = Promise.withResolvers<void>();
		const { harness, branches, cwd, root, delegation } = await open([
			async (_request, _options, _state, model) => {
				assert.equal(model.id, "faux-1");
				await finishChild.promise;
				return fauxAssistantMessage("Brief completed.");
			},
			async (request) => {
				assert.match(String(request.messages.at(-1)?.content), /Brief completed/);
				startedParent.resolve();
				await finishParent.promise;
				return fauxAssistantMessage("Acknowledged.");
			},
			(request) => {
				assert.equal(request.messages.at(-1)?.content, "Later");
				return fauxAssistantMessage("Later input handled.");
			},
		]);
		t.after(async () => {
			finishChild.resolve();
			finishParent.resolve();
			await harness.close(context);
			await rm(cwd, { recursive: true, force: true });
		});
		await delegation.spawn(root, { id: "review", brief: "Review" }, context);
		const settlement = new SessionSettlement(harness);
		await settlement.request(root, "settle", context);
		assert.equal((await branches.admitPrompt(root, prompt("Later"), context)).kind, "held");
		finishChild.resolve();
		await startedParent.promise;
		assert.deepEqual(await settlement.status(root, "settle", context), { status: "waiting" });
		finishParent.resolve();
		assert.equal(
			(await (await branches.submit(root, prompt("Later"), context)).wait(context)).status,
			"done",
		);
		assert.deepEqual(await settlement.status(root, "settle", context), { status: "settled" });
	},
);

void test(
	"a delegate tool call from earlier work joins a settlement already in progress",
	{ timeout: 10_000 },
	async (t) => {
		const parentStarted = Promise.withResolvers<void>();
		const startTool = Promise.withResolvers<void>();
		const childStarted = Promise.withResolvers<void>();
		const finishChild = Promise.withResolvers<void>();
		const followTool: FauxResponseStep = async (request) => {
			const last = request.messages.at(-1);
			if (last?.role === "user") {
				assert.equal(last.content, "Independent review");
				childStarted.resolve();
				await finishChild.promise;
				return fauxAssistantMessage("Review finding.");
			}
			assert.equal(last?.role, "toolResult");
			assert.match(JSON.stringify(last), /Subagent \d+ started/);
			return fauxAssistantMessage("Parent turn completed.");
		};
		const { harness, branches, catalog, cwd, root } = await open([
			async () => {
				parentStarted.resolve();
				await startTool.promise;
				return fauxAssistantMessage([fauxToolCall("delegate", { brief: "Independent review" })], {
					stopReason: "toolUse",
				});
			},
			followTool,
			followTool,
			(request) => {
				assert.match(String(request.messages.at(-1)?.content), /Review finding/);
				return fauxAssistantMessage("Parent handled the review.");
			},
			(request) => {
				assert.equal(request.messages.at(-1)?.content, "Later input");
				return fauxAssistantMessage("Later answered.");
			},
		]);
		t.after(async () => {
			startTool.resolve();
			finishChild.resolve();
			await harness.close(context);
			await rm(cwd, { recursive: true, force: true });
		});
		const first = await branches.submit(root, prompt("Earlier input"), context);
		await parentStarted.promise;
		const settlement = new SessionSettlement(harness);
		await settlement.request(root, "tool-cutoff", context);
		assert.equal((await branches.admitPrompt(root, prompt("Later input"), context)).kind, "held");
		startTool.resolve();
		await childStarted.promise;
		assert.equal((await first.wait(context)).status, "done");
		assert.equal((await catalog.sessionTree(root, context))?.delegates?.length, 1);
		assert.deepEqual(await settlement.status(root, "tool-cutoff", context), { status: "waiting" });
		finishChild.resolve();
		assert.equal(
			(await (await branches.submit(root, prompt("Later input"), context)).wait(context)).status,
			"done",
		);
		assert.deepEqual(await settlement.status(root, "tool-cutoff", context), { status: "settled" });
	},
);

void test(
	"targeted cancellation drains nested delegates and Bash without waking the cancelled branch",
	{ timeout: 10_000 },
	async (t) => {
		const nestedStarted = Promise.withResolvers<void>();
		const siblingStarted = Promise.withResolvers<void>();
		const finishNested = Promise.withResolvers<void>();
		const finishSibling = Promise.withResolvers<void>();
		const { harness, branches, cwd, root, delegation } = await open([
			bashCall,
			fauxAssistantMessage("Bash handed off."),
			(request) => {
				assert.match(String(request.messages.at(-1)?.content), /Bash handed off/);
				return fauxAssistantMessage("Noted.");
			},
			async () => {
				nestedStarted.resolve();
				await finishNested.promise;
				return fauxAssistantMessage("Nested answer should not wake the parent.");
			},
			async () => {
				siblingStarted.resolve();
				await finishSibling.promise;
				return fauxAssistantMessage("Sibling completed.");
			},
			(request) => {
				assert.match(String(request.messages.at(-1)?.content), /Subagent cancelled/);
				return fauxAssistantMessage("Cancellation acknowledged.");
			},
			(request) => {
				assert.match(String(request.messages.at(-1)?.content), /Sibling completed/);
				return fauxAssistantMessage("Sibling result received.");
			},
		]);
		t.after(async () => {
			finishNested.resolve();
			finishSibling.resolve();
			await writeFile(join(cwd, "release"), "");
			await harness.close(context);
			await rm(cwd, { recursive: true, force: true });
		});
		await writeFile(join(cwd, "keepalive"), "");
		const parent = await harness.conversation(root, context);
		assert.ok(parent);
		const child = await delegation.spawn(root, { id: "child", brief: "Run Bash" }, context);
		const target = await harness.conversation(child.id, context);
		assert.ok(target);
		await waitForDelegateBrief(harness, child.id);
		await target.waitForIdle(context);
		await waitForReports(harness, child.id);
		await parent.waitForIdle(context);
		const jobs = new BashJobRuntime(harness);
		const [job] = Object.keys(await jobs.list(child.id, context));
		assert.ok(job);
		const nested = await delegation.spawn(child.id, { id: "nested", brief: "Nested request" }, context);
		await nestedStarted.promise;
		const sibling = await delegation.spawn(root, { id: "sibling", brief: "Unrelated request" }, context);
		await siblingStarted.promise;
		await branches.stop(child.id, context);
		assert.equal((await jobs.list(child.id, context))[job]?.state, "running");
		const cancellation = delegation.cancel(child.id, context);
		for (let i = 0; i < 50; i++) {
			if ((await harness.snapshot(Delegate, nested.id, context))?.cancellation) {
				break;
			}
			await tick();
		}
		assert.ok((await harness.snapshot(Delegate, nested.id, context))?.cancellation);
		finishNested.resolve();
		assert.deepEqual(await cancellation, { status: "cancelled" });
		assert.deepEqual(await delegation.cancel(child.id, context), { status: "cancelled" });
		assert.deepEqual(await delegation.cancel(nested.id, context), { status: "cancelled" });
		assert.equal((await harness.snapshot(Delegate, sibling.id, context))?.cancellation, undefined);
		assert.equal((await jobs.list(child.id, context))[job]?.state, "cancelled");
		assert.equal(await readFile(join(cwd, "launches"), "utf8"), "started\n");
		await assert.rejects(readFile(join(cwd, "finished"), "utf8"), { code: "ENOENT" });
		await assert.rejects(
			branches.submit(child.id, prompt("Do not restart"), context),
			/Subagent was cancelled/,
		);
		const history = await target.entries({}, 30, undefined, context);
		assert.equal(history.items.filter((entry) => entry.kind === "nest.background-outcome").length, 2);
		await parent.waitForIdle(context);
		finishSibling.resolve();
		await waitForReports(harness, sibling.id);
		await parent.waitForIdle(context);
		const notices = (await parent.entries({}, 30, undefined, context)).items.flatMap(
			(entry) => entry.model ?? [],
		);
		assert.equal(
			notices.filter(
				(message) => message.role === "user" && String(message.content).includes("Subagent cancelled."),
			).length,
			1,
		);
	},
);

void test(
	"unavailable explicit delegate model reports failure without falling back",
	{ timeout: 10_000 },
	async (t) => {
		let calls = 0;
		const { harness, cwd, root, delegation } = await open([
			(request, _options, _state, model) => {
				calls++;
				assert.equal(model.id, "faux-1");
				assert.match(String(request.messages.at(-1)?.content), /Turn ended without an answer/);
				return fauxAssistantMessage("Unavailable model noted.");
			},
		]);
		t.after(async () => {
			await harness.close(context);
			await rm(cwd, { recursive: true, force: true });
		});
		const child = await delegation.spawn(
			root,
			{ id: "unavailable", brief: "Delegate brief", model: { provider: "faux", modelId: "missing" } },
			context,
		);
		const { items } = await harness.commit(
			(tx) => tx.scanTasks({ conversationId: child.id, kind: "nest.drain-branch-admission" }, 10),
			context,
		);
		assert.ok(items[0]);
		await harness.waitForTask(items[0].id, context);
		await waitForReports(harness, child.id);
		const parent = await harness.conversation(root, context);
		assert.ok(parent);
		await parent.waitForIdle(context);
		assert.equal(calls, 1);
	},
);

for (const [boundary, position] of [
	["delivery", "before SQLite"],
	["delivery", "after SQLite"],
	["spawn", "after SQLite"],
] as const) {
	void test(
		`delegate ${boundary} recovers exactly once after a writer kill ${position}`,
		{ timeout: 10_000 },
		async (t) => {
			const cwd = await mkdtemp(join(tmpdir(), "nest-delegate-crash-"));
			await git(cwd, "init", "-q");
			const child = fork(
				new URL("./fixtures/delegation-crash.ts", import.meta.url),
				[cwd, position, boundary],
				{
					stdio: ["ignore", "ignore", "inherit", "ipc"],
					execArgv: [],
				},
			);
			const exit = once(child, "exit");
			let close: (() => Promise<void>) | undefined = undefined;
			t.after(async () => {
				child.kill("SIGKILL");
				await exit;
				await close?.();
				await rm(cwd, { recursive: true, force: true });
			});
			const [reached] = await Promise.race([
				once(child, "message"),
				exit.then(() => assert.fail(`Writer did not reach ${boundary}`)),
			]);
			assert.equal(reached, "commit-reached");
			assert.equal(child.kill("SIGKILL"), true);
			assert.equal((await exit)[1], "SIGKILL");
			const { harness, catalog, branches, delegation } = await openDelegation(
				cwd,
				[
					...(boundary === "spawn" ? [finishTool, finishTool] : []),
					(request) => {
						assert.match(String(request.messages.at(-1)?.content), /A saved delegate answer/);
						return fauxAssistantMessage("Received after restart.");
					},
				],
				await openNodeSqliteStorage(join(cwd, "durable.sqlite")),
			);
			close = () => harness.close(context);
			const location = await resolveCheckout(cwd);
			const [root] = await catalog.projectSessions(location.project, context);
			assert.ok(root);
			if (boundary === "spawn") {
				const original = await branches.submit(
					root.id,
					{ ...prompt("Start a delegate"), requestId: "start" },
					context,
				);
				assert.equal((await original.wait(context)).status, "done");
			} else {
				await delegation.spawn(root.id, { id: "saved", brief: "Record the result" }, context);
			}
			const tree = await catalog.sessionTree(root.id, context);
			assert.equal(tree?.delegates?.length, 1);
			const [link] = tree.delegates;
			assert.ok(link);
			await waitForDelegateBrief(harness, link.id);
			await waitForReports(harness, link.id);
			const parent = await harness.conversation(root.id, context);
			assert.ok(parent);
			await parent.waitForIdle(context);
			const entries = (await parent.entries({}, 30, undefined, context)).items;
			assert.equal(entries.filter(({ kind }) => kind === "nest.delegate-spawn").length, 1);
			const messages = entries.flatMap((entry) => entry.model ?? []);
			assert.equal(
				messages.filter(
					(message) => message.role === "user" && String(message.content).includes("A saved delegate answer"),
				).length,
				1,
			);
			assert.ok(
				messages.some(
					(message) =>
						message.role === "assistant" &&
						JSON.stringify(message.content).includes("Received after restart."),
				),
			);
		},
	);
}

const finishTool: FauxResponseStep = (request) => {
	if (request.messages.at(-1)?.role === "toolResult") {
		assert.match(JSON.stringify(request.messages.at(-1)), /Subagent \d+ started/);
		return fauxAssistantMessage("Spawn finished after restart.");
	}
	assert.equal(request.messages.at(-1)?.content, "Record the result");
	return fauxAssistantMessage("A saved delegate answer.");
};

function prompt(text: string) {
	return { text, requestId: text, mode: "followUp" } as const;
}

async function open(responses: Array<FauxResponseStep>) {
	const cwd = await mkdtemp(join(tmpdir(), "nest-delegate-"));
	await git(cwd, "init", "-q");
	const opened = await openDelegation(cwd, responses);
	const { catalog } = opened;
	const { id: root } = await catalog.createProjectSession(
		await resolveCheckout(cwd),
		{ model: { provider: "faux", modelId: "faux-1" }, instructions: "Trusted workspace guidance" },
		context,
	);
	return { ...opened, cwd, root };
}

async function waitForDelegateBrief(harness: Harness, target: ConversationId) {
	const placed = await waitForAdmission(
		harness,
		{ kind: "held", target, requestId: `nest.delegate-brief:${target}` },
		context,
	);
	assert.ok(placed?.status === "admitted");
	const brief = await harness.submission(placed.id, context);
	assert.ok(brief);
	assert.equal((await brief.wait(context)).status, "done");
}

async function waitForReports(harness: Harness, child: ConversationId) {
	const { items } = await harness.commit(
		(tx) => tx.scanTasks({ conversationId: child, kind: "nest.report-delegate-turn" }, 10),
		context,
	);
	assert.ok(items.length);
	for (const { id } of items) {
		assert.equal((await harness.waitForTask(id, context)).state.outcome.status, "completed");
	}
}
