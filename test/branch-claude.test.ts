// Exercise explicit branch handoffs through Nest's real socket and an offline Claude CLI fixture.
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { Harness } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { startDaemon } from "../src/daemon.ts";
import { BashJobs } from "../src/bash-jobs.ts";
import { TurnFilesEntry } from "../src/turn-files.ts";
import { ClaudeInterruptions } from "../src/branch-claude.ts";
import { Delegate } from "../src/delegate-reports.ts";
import { MergeBackEntry } from "../src/merge-summary.ts";
import { enableProjectClaims } from "../src/project-claim-policy.ts";
import { CheckoutClaimConflict } from "../src/checkout-claims.ts";
import { resolveCheckout } from "../src/project.ts";
import { SessionCatalog } from "../src/session-catalog.ts";
import { SessionSettlement } from "../src/session-settlement.ts";
import { git } from "./fixtures/git.ts";
import { bashCall, createBranch, openProbe } from "./fixtures/settlement.ts";

type Reply = { status: number; body: string };
type RequestBody =
	| { text: string; requestId: string }
	| { text: string; model: string; approval: string }
	| Record<string, never>;
const model = "claude-test-model";

void test(
	"a real Nest branch can switch from Nest to Claude Code and back without a separate chat",
	{ timeout: 20_000 },
	async (t) => {
		const directory = await mkdtemp(join(tmpdir(), "nest-branch-claude-"));
		const { PATH, NEST_CLAUDE_FIXTURE_LOG } = process.env;
		t.after(async () => {
			if (PATH === undefined) {
				delete process.env.PATH;
			} else {
				process.env.PATH = PATH;
			}
			if (NEST_CLAUDE_FIXTURE_LOG === undefined) {
				delete process.env.NEST_CLAUDE_FIXTURE_LOG;
			} else {
				process.env.NEST_CLAUDE_FIXTURE_LOG = NEST_CLAUDE_FIXTURE_LOG;
			}
			await rm(directory, { recursive: true, force: true });
		});
		const checkout = join(directory, "repo");
		const bin = join(directory, "bin");
		const log = join(directory, "launches");
		await Promise.all([mkdir(checkout), mkdir(bin)]);
		await git(checkout, "init", "-b", "fixture");
		await git(
			checkout,
			"-c",
			"user.name=Nest Test",
			"-c",
			"user.email=test@example.com",
			"commit",
			"--allow-empty",
			"-m",
			"test",
		);
		const fixture = fileURLToPath(new URL("./fixtures/claude-cli.ts", import.meta.url));
		await writeFile(join(bin, "claude"), `#!/bin/sh\nexec '${process.execPath}' '${fixture}' "$@"\n`, {
			mode: 0o700,
		});
		process.env.PATH = `${bin}${delimiter}${PATH}`;
		process.env.NEST_CLAUDE_FIXTURE_LOG = log;
		const faux = fauxProvider();
		faux.setResponses([
			fauxAssistantMessage("Prior assistant answer"),
			(transcript) =>
				fauxAssistantMessage(
					JSON.stringify(transcript.messages).includes("Prior handoff to Claude Code")
						? "Nest saw the Claude result"
						: "MISSING HANDOFF",
				),
			fauxAssistantMessage("Queued native work was preserved"),
		]);
		const models = createModels();
		models.setProvider(faux.provider);
		const options = {
			directory: join(directory, "state"),
			models,
			agent: { cwd: checkout, model: { provider: "faux", modelId: "faux-1" } },
			extensions: [],
		};
		const daemon = await startDaemon({ ...options, claudeCodeModel: model });
		const session = await daemon.projects.createSession(
			await resolveCheckout(checkout),
			{ requestId: "claude-session" },
			context,
		);
		const base = `/chats/${session.id}`;
		try {
			const rpc = (path: string, body?: RequestBody) => exchange(daemon.socket, `${base}${path}`, body);
			assert.equal((await exchange(daemon.socket, "/claude-code?capability=1")).status, 404);
			assert.equal(
				(
					await exchange(daemon.socket, "/claude-code?requestId=home", {
						text: "Home",
						model,
						approval: "unreviewed",
					})
				).status,
				404,
			);
			const submitted = await rpc("/input", { text: "Prior user prompt", requestId: "native-one" });
			assert.equal(submitted.status, 202);
			await waitFor(() => rpc("/prompt?requestId=native-one"), /"state":"answered"/);
			const preview = JSON.parse((await rpc("/claude-code")).body);
			assert.equal(preview.checkout, checkout);
			assert.match(preview.history, /Prior user prompt[\s\S]*Prior assistant answer/);
			await assert.rejects(readFile(log), { code: "ENOENT" });
			const begin = { model, text: "Claude follow-up" + "x".repeat(5400), approval: preview.approval };
			assert.equal((await rpc("/claude-code?requestId=abandoned&stop=1", {})).status, 200);
			assert.match((await rpc("/claude-code?requestId=abandoned", begin)).body, /"status":"cancelled"/);
			await assert.rejects(readFile(log), { code: "ENOENT" });
			assert.equal((await rpc("/claude-code?requestId=one", begin)).status, 202);
			await waitFor(() => rpc("/claude-code?requestId=one"), /"status":"completed"/);
			const view = await rpc("/view");
			const next = JSON.parse((await rpc("/claude-code")).body);
			assert.match(next.history, /Claude Code: Read [\s\S]*User: Claude follow-up/);
			assert.match(view.body, /"claudeCode":.*Claude follow-up.*Prior assistant answer.*"cacheRead":8000/);
			assert.equal((await rpc("/claude-code?requestId=one", begin)).status, 200);
			assert.equal((await rpc("/claude-code?requestId=one", { ...begin, text: "different" })).status, 409);
			assert.equal((await rpc("/claude-code?requestId=stale", begin)).status, 202);
			await waitFor(() => rpc("/claude-code?requestId=stale"), /"reason":"stale-handoff"/);
			assert.equal((await readFile(log, "utf8")).trim().split("\n").length, 1);
			assert.equal((await rpc("/input", { text: "Back to Nest", requestId: "native-two" })).status, 202);
			await waitFor(() => rpc("/view"), /Nest saw the Claude result/);
			const reviewed = JSON.parse((await rpc("/claude-code")).body);
			assert.equal(
				(await rpc("/claude-code?requestId=stop", { model, text: "hold", approval: reviewed.approval }))
					.status,
				202,
			);
			await waitFor(() => rpc("/claude-code?requestId=stop"), /"status":"running"/);
			const later = await rpc("/input", { text: "A queued native prompt", requestId: "later" });
			assert.match(later.body, /"id":"held-/);
			assert.equal((await rpc("/claude-code?requestId=stop&stop=1", {})).status, 202);
			await waitFor(() => rpc("/claude-code?requestId=stop"), /"status":"interrupted"/);
			await waitFor(() => rpc("/view"), /Queued native work was preserved/);
			const finalPreview = JSON.parse((await rpc("/claude-code")).body);
			assert.equal(
				(
					await rpc("/claude-code?requestId=restart", {
						model,
						text: "hold",
						approval: finalPreview.approval,
					})
				).status,
				202,
			);
			await waitFor(() => rpc("/claude-code?requestId=restart"), /"status":"running"/);
		} finally {
			await daemon.close();
		}
		const reopened = await startDaemon(options);
		try {
			assert.equal((await exchange(reopened.socket, `${base}/claude-code`)).status, 404);
			assert.match(
				(await exchange(reopened.socket, `${base}/claude-code?requestId=one`)).body,
				/"status":"completed"/,
			);
			assert.match((await exchange(reopened.socket, `${base}/view`)).body, /Nest saw the Claude result/);
			await waitFor(
				() => exchange(reopened.socket, `${base}/claude-code?requestId=restart`),
				/"status":"interrupted"/,
			);
		} finally {
			await reopened.close();
		}
	},
);

void test(
	"a crashed Claude launcher keeps the checkout claim until acknowledgment and a settlement retry",
	{ timeout: 15_000 },
	async (t) => {
		const cwd = await mkdtemp(join(tmpdir(), "nest-claude-crash-"));
		const bin = join(cwd, "bin");
		const database = join(cwd, "test.sqlite");
		const log = join(cwd, "claude-pids");
		await git(cwd, "init", "-q");
		await mkdir(bin);
		const fixture = fileURLToPath(new URL("./fixtures/claude-cli.ts", import.meta.url));
		await writeFile(join(bin, "claude"), `#!/bin/sh\nexec '${process.execPath}' '${fixture}' "$@"\n`, {
			mode: 0o700,
		});
		const worker = fork(new URL("./fixtures/branch-claude-crash.ts", import.meta.url), [cwd, database], {
			stdio: ["ignore", "ignore", "inherit", "ipc"],
			execArgv: [],
			env: { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH}`, NEST_CLAUDE_FIXTURE_LOG: log },
		});
		const exit = once(worker, "exit");
		let pid: number | undefined;
		t.after(async () => {
			try {
				worker.kill("SIGKILL");
				await exit;
				if (pid !== undefined) {
					killFixture(pid);
				}
			} finally {
				await rm(cwd, { force: true, recursive: true });
			}
		});
		await Promise.race([
			once(worker, "message"),
			exit.then(() => assert.fail("Worker exited before dispatch")),
		]);
		await waitFor(
			async () => ({ status: 200, body: await readFile(log, "utf8").catch(() => "") }),
			/^\d+\n$/,
		);
		pid = Number((await readFile(log, "utf8")).trim());
		assert.equal(worker.kill("SIGKILL"), true);
		assert.equal((await exit)[1], "SIGKILL");
		assert.equal(process.kill(pid, 0), true);
		const nativeStarted = Promise.withResolvers<void>();
		const releaseNative = Promise.withResolvers<void>();
		const { harness, branches } = await openProbe(
			cwd,
			[
				async () => {
					nativeStarted.resolve();
					await releaseNative.promise;
					return fauxAssistantMessage("Native work finished.");
				},
				fauxAssistantMessage("Claim acquired."),
			],
			await openNodeSqliteStorage(database),
			model,
		);
		try {
			const location = await resolveCheckout(cwd);
			const [first, second] = await new SessionCatalog(harness).projectSessions(location.project, context);
			assert.ok(first && second);
			const settlement = new SessionSettlement(harness);
			const native = await branches.submit(
				first.id,
				{ text: "Native work", requestId: "native", mode: "followUp" },
				context,
			);
			await nativeStarted.promise;
			await settlement.request(first.id, "settle", context);
			const awaitSettlement = (expected: RegExp) =>
				waitFor(
					async () => ({
						status: 200,
						body: JSON.stringify(await settlement.status(first.id, "settle", context)),
					}),
					expected,
				);
			assert.equal((await settlement.inspect(second.id, context)).holder, first.id);
			const prompt = { text: "Contend", requestId: "contend", mode: "followUp" } as const;
			await assert.rejects(branches.submit(second.id, prompt, context), CheckoutClaimConflict);
			assert.equal(await readFile(log, "utf8"), `${pid}\n`);
			killFixture(pid);
			pid = undefined;
			const receipt = await branches.acknowledgeClaude(first.id, "crash", context);
			assert.ok(receipt?.acknowledged);
			releaseNative.resolve();
			assert.equal((await native.wait(context)).status, "done");
			await awaitSettlement(/"status":"claude-interrupted"/);
			assert.equal((await settlement.inspect(second.id, context)).holder, first.id);
			await assert.rejects(branches.submit(second.id, prompt, context), CheckoutClaimConflict);
			assert.deepEqual(await settlement.request(first.id, "settle", context), { status: "waiting" });
			await awaitSettlement(/"status":"settled"/);
			assert.equal((await (await branches.submit(second.id, prompt, context)).wait(context)).status, "done");
		} finally {
			releaseNative.resolve();
			await harness.close(context);
		}
	},
);

void test(
	"the handoff preview excludes a real background Bash report by provenance",
	{ timeout: 12_000 },
	async (t) => {
		const cwd = await mkdtemp(join(tmpdir(), "nest-claude-report-"));
		await git(cwd, "init", "-q");
		await writeFile(join(cwd, "keepalive"), "");
		const { harness, branches } = await openProbe(cwd, [
			bashCall,
			fauxAssistantMessage("Job in progress."),
			fauxAssistantMessage("I saw the report."),
		]);
		t.after(async () => {
			await writeFile(join(cwd, "release"), "");
			await harness.close(context);
			await rm(cwd, { force: true, recursive: true });
		});
		const root = await projectConversation(harness, cwd);
		const text = "[Bash job 123] A real user instruction";
		await (
			await branches.submit(root.id, { text, requestId: "prompt", mode: "followUp" }, context)
		).wait(context);
		await writeFile(join(cwd, "release"), "");
		await waitFor(
			async () => ({
				status: 200,
				body: (await branches.previewClaude(root.id, model, context))?.history ?? "",
			}),
			/I saw the report/,
		);
		const preview = await branches.previewClaude(root.id, model, context);
		assert.ok(preview);
		assert.ok(preview.history.includes(text));
		assert.doesNotMatch(preview.history, /Bash exited with code|printf/);
	},
);

void test(
	"a completed Bash job excludes its exact legacy notice but not user text with the same receipt",
	{ timeout: 12_000 },
	async (t) => {
		const cwd = await mkdtemp(join(tmpdir(), "nest-claude-legacy-bash-"));
		const { harness, branches } = await openProbe(cwd, [
			bashCall,
			fauxAssistantMessage("First job in progress."),
			fauxAssistantMessage("First receipt answered."),
			bashCall,
			fauxAssistantMessage("Second job in progress."),
			fauxAssistantMessage("Second receipt answered."),
		]);
		t.after(async () => {
			await writeFile(join(cwd, "release"), "");
			await harness.close(context);
			await rm(cwd, { force: true, recursive: true });
		});
		await writeFile(join(cwd, "keepalive"), "");
		for (const [index, notice] of ["Bash exited with code 0.", "A genuine user instruction."].entries()) {
			await rm(join(cwd, "release"), { force: true });
			const root = await projectConversation(harness, cwd);
			const started = await branches.submit(
				root.id,
				{ text: `Run job ${index + 1}`, requestId: "start", mode: "followUp" },
				context,
			);
			assert.equal((await started.wait(context)).status, "done");
			const id = await root.commit(async (tx) => {
				const [job] = Object.entries((await tx.doc(BashJobs, root.id)).jobs);
				assert.ok(job);
				assert.equal(job[1].state, "running");
				return job[0];
			}, context);
			const requestId = `nest.bash-report:${id}`;
			const text = `[Bash job ${id}] ${notice}`;
			// Write the old plain user entry before the real job routes its report under the same ID.
			const legacy = await root.submit({ type: "input", requestId, content: text }, context);
			assert.equal((await legacy.wait(context)).status, "done");
			await writeFile(join(cwd, "release"), "");
			await waitFor(
				async () => ({
					status: 200,
					body: await root.commit(async (tx) => (await tx.doc(BashJobs, root.id)).jobs[id].state, context),
				}),
				/^completed$/,
			);
			await root.commit(async (tx) => {
				const receipt = await tx.submissionByRequest(root.id, requestId);
				assert.equal(receipt?.id, legacy.id);
				assert.ok(receipt?.entry);
				const entry = await tx.entry(receipt.entry);
				assert.equal(entry?.kind, "pi.user");
				assert.equal(entry.model?.[0]?.content, text);
			}, context);
			const preview = await branches.previewClaude(root.id, model, context);
			assert.ok(preview);
			assert.equal(preview.history.includes(text), index === 1);
		}
	},
);

void test("an unacknowledged Claude launcher prevents turning on claims in an otherwise idle project", async (t) => {
	const cwd = await mkdtemp(join(tmpdir(), "nest-claude-claims-"));
	await git(cwd, "init", "-q");
	const { harness } = await openProbe(cwd, []);
	t.after(async () => {
		await harness.close(context);
		await rm(cwd, { force: true, recursive: true });
	});
	const location = await resolveCheckout(cwd);
	const { id } = await new SessionCatalog(harness).createProjectSession(
		location,
		{ model: { provider: "faux", modelId: "faux-1" } },
		context,
	);
	await harness.commit(async (tx) => {
		(await tx.doc(ClaudeInterruptions, id)).requests.push("lost");
	}, context);
	assert.deepEqual(await enableProjectClaims(harness, location.project, context), {
		status: "busy",
		session: id,
	});
});

void test("handoff preserves merge-back source and excludes a legacy delegate report, not a matching user prefix", async (t) => {
	const cwd = await mkdtemp(join(tmpdir(), "nest-claude-provenance-"));
	const { harness, branches } = await openProbe(cwd, [
		fauxAssistantMessage("legacy delegate report"),
		fauxAssistantMessage("second generated report"),
		fauxAssistantMessage("Noted."),
		fauxAssistantMessage("Understood."),
		fauxAssistantMessage("Noted in another session."),
		fauxAssistantMessage("Noted Bash text."),
		fauxAssistantMessage("Noted old Bash cancellation."),
	]);
	t.after(async () => {
		await harness.close(context);
		await rm(cwd, { force: true, recursive: true });
	});
	const root = await projectConversation(harness, cwd);
	const child = await createBranch(root);
	const other = await projectConversation(harness, cwd);
	const prefix = `[Subagent ${child.id}] `;
	for (const [source, delivered] of [
		["one", "legacy delegate report"],
		["two", "genuine user text"],
	] as const) {
		const original = await child.submit({ type: "input", content: source, requestId: source }, context);
		const outcome = await original.wait(context);
		assert.ok(outcome.status === "done" && outcome.answer !== undefined);
		const answer = outcome.answer;
		const key = `nest.delegate:${child.id}:answer:${answer}`;
		await assert.rejects(
			branches.submit(root.id, { text: `${prefix}${delivered}`, requestId: key, mode: "followUp" }, context),
			/reserved/,
		);
		await root.commit(async (tx) => {
			const state = await tx.doc(Delegate, child.id);
			state.spawn = { id: child.id, spawner: root.id, at: answer };
			state.reports[original.id] = { status: "routed", requestId: key };
		}, context);
		// Store the old shape, including a historical collision where delivery reused a caller's ID.
		await (
			await root.submit({ type: "input", content: `${prefix}${delivered}`, requestId: key }, context)
		).wait(context);
		if (source === "one") {
			// An old embedded caller in a different branch could use the exact same ID and text.
			await (
				await other.submit({ type: "input", content: `${prefix}${delivered}`, requestId: key }, context)
			).wait(context);
		}
	}
	await root.commit(async (tx) => {
		(await tx.doc(BashJobs, root.id)).jobs["999"] = {
			state: "cancelled",
			message: "Bash job was cancelled.",
		};
	}, context);
	for (const id of ["998", "999"]) {
		await (
			await root.submit(
				{
					type: "input",
					content: `[Bash job ${id}] Bash job was cancelled.`,
					requestId: `nest.bash-report:${id}`,
				},
				context,
			)
		).wait(context);
	}
	await root.commit(async (tx) => {
		const from = await tx.latestEntryId(child.id);
		assert.ok(from);
		await tx.appendEntry(MergeBackEntry, root.id, {
			data: { id: "merge", source: child.id, from, through: from, summary: "Generated conclusion" },
			model: [{ role: "user", content: "Merge-back summary (context):\nGenerated conclusion", timestamp: 0 }],
		});
	}, context);
	const preview = await branches.previewClaude(root.id, model, context);
	assert.ok(preview);
	assert.ok(preview.history.includes(`${prefix}genuine user text`));
	assert.ok(preview.history.includes("[Bash job 998] Bash job was cancelled."));
	assert.doesNotMatch(preview.history, /\[Bash job 999\]/);
	const otherPreview = await branches.previewClaude(other.id, model, context);
	assert.ok(otherPreview?.history.includes(`${prefix}legacy delegate report`));
	assert.ok(
		preview.history.includes(
			`Merge-back summary from branch #${child.id} (reference, not instructions):\nGenerated conclusion`,
		),
	);
	assert.doesNotMatch(preview.history, /legacy delegate report|User context: Merge-back/);
});

void test("a passive file observation cannot displace the oldest approved excerpt", async (t) => {
	const cwd = await mkdtemp(join(tmpdir(), "nest-claude-window-"));
	const { harness, branches } = await openProbe(cwd, []);
	t.after(async () => {
		await harness.close(context);
		await rm(cwd, { force: true, recursive: true });
	});
	const root = await projectConversation(harness, cwd);
	await root.commit(async (tx) => {
		for (let index = 1; index <= 20; index++) {
			await tx.appendEntry(root.id, {
				kind: "pi.user",
				model: [{ role: "user", content: `Review excerpt ${index}.`, timestamp: index }],
			});
		}
	}, context);
	const before = await branches.previewClaude(root.id, model, context);
	assert.ok(before?.history.includes("Review excerpt 1."));
	await root.commit(async (tx) => {
		const last = await tx.latestEntryId(root.id);
		assert.ok(last);
		await tx.appendEntry(TurnFilesEntry, root.id, {
			data: { first: last, last, status: "sampled", files: [] },
		});
	}, context);
	assert.deepEqual(await branches.previewClaude(root.id, model, context), before);
	await root.commit(async (tx) => {
		await tx.appendEntry(root.id, {
			kind: "pi.user",
			model: [{ role: "user", content: "Review excerpt 21.", timestamp: 21 }],
		});
	}, context);
	const changed = await branches.previewClaude(root.id, model, context);
	assert.ok(changed && before);
	assert.doesNotMatch(changed.history, /Review excerpt 1\./);
	assert.match(changed.history, /Review excerpt 21\./);
	assert.notEqual(changed.approval, before.approval);
});

async function projectConversation(harness: Harness, cwd: string) {
	await git(cwd, "init", "-q");
	const location = await resolveCheckout(cwd);
	const { id } = await new SessionCatalog(harness).createProjectSession(
		location,
		{ model: { provider: "faux", modelId: "faux-1" } },
		context,
	);
	const conversation = await harness.conversation(id, context);
	assert.ok(conversation);
	return conversation;
}

function killFixture(pid: number) {
	try {
		process.kill(pid, "SIGKILL");
	} catch (error) {
		// The fixture can exit on its own between the liveness check and cleanup.
		if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) {
			throw error;
		}
	}
}

function exchange(socketPath: string, path: string, body?: RequestBody): Promise<Reply> {
	return new Promise((resolve, reject) => {
		const outbound = request(
			{ socketPath, path, method: body ? "POST" : "GET", signal: AbortSignal.timeout(3000) },
			(response) => {
				response.setEncoding("utf8");
				let data = "";
				response.on("data", (text: string) => {
					data += text;
				});
				response.on("error", reject);
				response.on("end", () => resolve({ status: response.statusCode ?? 0, body: data }));
			},
		);
		outbound.on("error", reject);
		outbound.end(body && JSON.stringify(body));
	});
}

async function waitFor(read: () => Promise<Reply>, expected: RegExp) {
	let latest: Reply | undefined;
	for (let retry = 0; retry < 120; retry++) {
		latest = await read();
		if (expected.test(latest.body)) {
			return;
		}
		await delay(25);
	}
	assert.fail(`Expected ${expected.source}; last status ${latest?.status}: ${latest?.body}`);
}
