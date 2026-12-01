// Use real SQLite and faux turns to verify the local runtime timeline and its inspection scope.
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { startDaemon } from "../src/daemon.ts";

void test(
	"query durable prompt waits, a retry, and daemon lifecycle without exposing another branch",
	{ timeout: 12_000 },
	async (t) => {
		const directory = await mkdtemp(join(tmpdir(), "nest-runtime-"));
		const faux = fauxProvider();
		const models = createModels();
		models.setProvider(faux.provider);
		const options = {
			directory,
			models,
			extensions: [],
			agent: { cwd: directory, model: { provider: "faux", modelId: "faux-1" } },
		};
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let daemon = await startDaemon(options);
		t.after(async () => {
			release.resolve();
			try {
				await daemon.close();
			} finally {
				await rm(directory, { recursive: true, force: true });
			}
		});
		const child = await daemon.branches.forkStart(daemon.root, { id: "other" }, context);
		assert.equal(child.status, "forked");
		faux.setResponses([
			fauxAssistantMessage("Child finished."),
			async () => {
				entered.resolve();
				await release.promise;
				return fauxAssistantMessage([], {
					stopReason: "error",
					errorMessage: "503 Service Unavailable PRIVATE_RETRY",
				});
			},
			fauxAssistantMessage("Recovered."),
			fauxAssistantMessage("Queued turn finished."),
		]);
		const source = await daemon.branches.submit(child.branch, prompt("PRIVATE_CHILD"), context);
		const sourceOutcome = await source.wait(context);
		assert.equal(sourceOutcome.status, "done");
		assert.ok(sourceOutcome.answer);
		const first = await daemon.branches.submit(
			daemon.root,
			prompt("PRIVATE_PROMPT", "PRIVATE_REQUEST_ID"),
			context,
		);
		await entered.promise;
		await daemon.branches.deliverMergeBack(
			child.branch,
			{ id: "merge", from: child.at, through: sourceOutcome.answer, summary: "PRIVATE_SUMMARY" },
			context,
		);
		const secondPrompt = prompt("PRIVATE_HELD_PROMPT", "PRIVATE_HELD_REQUEST_ID");
		assert.equal((await daemon.branches.admitPrompt(daemon.root, secondPrompt, context)).kind, "held");
		release.resolve();
		assert.equal((await first.wait(context)).status, "done");
		const second = await daemon.branches.submit(daemon.root, secondPrompt, context);
		assert.equal((await second.wait(context)).status, "done");
		await daemon.close();

		const events = inspect(directory, "SELECT * FROM runtime_events ORDER BY id");
		assert.doesNotMatch(JSON.stringify(events), /PRIVATE_/);
		const accepted = events.find((row) => row.kind === "prompt_admitted" && row.submission_id === second.id);
		const held = events.find((row) => row.kind === "prompt_held" && row.conversation_id === daemon.root);
		const promoted = events.find(
			(row) => row.kind === "held_prompt_promoted" && row.submission_id === second.id,
		);
		assert.equal(typeof held?.held_ref, "string");
		assert.equal(held?.held_ref, promoted?.held_ref);
		assert.equal(promoted?.durable_seq, accepted?.durable_seq);
		assert.ok(Number(held?.at_ms) <= Number(accepted?.at_ms));
		const retry = events.find((row) => row.kind === "model_retry_scheduled");
		assert.equal(retry?.attempt, 1);
		assert.ok(Number(retry.retry_at_ms) > Number(retry.at_ms));
		assert.equal(
			events.filter((row) => row.kind === "turn_started" && row.conversation_id === daemon.root).length,
			2,
		);
		assert.equal(
			events.filter((row) => row.kind === "turn_ended" && row.conversation_id === daemon.root).length,
			2,
		);
		assert.equal(events.at(-1)?.kind, "daemon_stopped");

		daemon = await startDaemon(options);
		await setTimeout(2);
		faux.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("nest_inspect_query", {
						sql: "SELECT kind, conversation_id FROM runtime_events ORDER BY id",
					}),
				],
				{ stopReason: "toolUse" },
			),
			({ messages }) => {
				const tool = messages.findLast(({ role }) => role === "toolResult");
				assert.equal(tool?.role, "toolResult");
				assert.equal(tool.isError, false);
				const result = JSON.stringify(tool.content);
				assert.match(result, /runtimeAvailable\\":true/);
				assert.match(result, /model_retry_scheduled/);
				assert.match(result, /daemon_stopped/);
				assert.equal(result.match(/prompt_admitted/g)?.length, 2);
				assert.ok(!result.includes(`conversation_id\\":${child.branch}`));
				assert.doesNotMatch(result, /daemon_unclean_exit/);
				return fauxAssistantMessage("Read only the authorized runtime timeline.");
			},
		]);
		const investigation = await daemon.branches.submit(
			daemon.root,
			prompt("/nest-inspect Why did the prompt wait?", "inspect"),
			context,
		);
		assert.equal((await investigation.wait(context)).status, "done");
	},
);

void test(
	"a killed daemon is marked unclean on the next start, with observation time and previous instance ID",
	{ timeout: 8000 },
	async (t) => {
		const directory = await mkdtemp(join(tmpdir(), "nest-runtime-kill-"));
		const child = fork(new URL("./fixtures/offline-daemon.ts", import.meta.url), [directory], {
			stdio: ["ignore", "ignore", "ignore", "ipc"],
		});
		const exited = once(child, "exit");
		t.after(async () => {
			child.kill("SIGKILL");
			await exited;
			await rm(directory, { recursive: true, force: true });
		});
		const [message] = await once(child, "message");
		assert.equal(message, "ready");
		child.kill("SIGKILL");
		assert.deepEqual(await exited, [null, "SIGKILL"]);
		const faux = fauxProvider();
		const models = createModels();
		models.setProvider(faux.provider);
		const observedAfter = Date.now();
		const restarted = await startDaemon({
			directory,
			models,
			extensions: [],
			agent: { model: { provider: "faux", modelId: "faux-1" } },
		});
		await restarted.close();
		const events = inspect(directory, "SELECT * FROM runtime_events ORDER BY id");
		assert.deepEqual(
			events.map(({ kind }) => kind),
			["daemon_started", "daemon_unclean_exit", "daemon_started", "daemon_stopped"],
		);
		assert.equal(events[1].previous_daemon_id, events[0].daemon_id);
		assert.equal(events[1].daemon_id, events[2].daemon_id);
		assert.ok(Number(events[1].at_ms) >= observedAfter);
	},
);

function prompt(text: string, requestId = text) {
	return { mode: "followUp" as const, requestId, text };
}

function inspect(directory: string, sql: string) {
	const db = new DatabaseSync(join(directory, "runtime.sqlite"), { readOnly: true });
	try {
		return db.prepare(sql).all();
	} finally {
		db.close();
	}
}
