// Check observations around a real tool round without attributing edits to the agent.
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, Harness, MemoryStorage } from "@earendil-works/pi-durable";
import { createBashExtension } from "../src/bash-jobs.ts";
import { BranchRuntime, branchRuntimeExtension, branchSettings } from "../src/branch-runtime.ts";
import { ConversationHistory } from "../src/conversation-history.ts";
import { resolveCheckout } from "../src/project.ts";
import { SessionCatalog } from "../src/session-catalog.ts";
import { createTurnFilesExtension, TurnFilesEntry } from "../src/turn-files.ts";
import { git } from "./fixtures/git.ts";

void test(
	"completed turns record net observed changes, not pre-existing edits or ignored files",
	{ timeout: 10_000 },
	async (t) => {
		const { branch, runtime, cwd, history } = await workspace(t, [
			fauxAssistantMessage(
				[
					fauxToolCall("bash", {
						command:
							"printf new >> 'dirty file'; rm removed; printf created > 'new file'; printf ignored > ignored",
					}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("Files updated."),
			fauxAssistantMessage("No files changed."),
			fauxAssistantMessage("Failure", { stopReason: "error" }),
		]);
		await writeFile(join(cwd, ".gitignore"), "ignored\n");
		for (const file of ["dirty file", "unchanged", "removed"]) {
			await writeFile(join(cwd, file), "base\n");
		}
		await git(cwd, "add", "--", ".");
		await git(
			cwd,
			"-c",
			"user.name=Nest",
			"-c",
			"user.email=nest@example.invalid",
			"commit",
			"-m",
			"initial",
		);
		await writeFile(join(cwd, "dirty file"), "already dirty\n");
		await writeFile(join(cwd, "unchanged"), "unrelated local edit\n");
		const changed = await (await runtime.submit(branch.id, prompt("Change files"), context)).wait(context);
		assert.equal(changed.status, "done");
		await branch.waitForIdle(context);
		const files = (await branch.entries({}, 50, undefined, context)).items.filter((entry) =>
			TurnFilesEntry.is(entry),
		);
		assert.deepEqual(
			files.map(({ data }) => data),
			[
				{
					first: changed.entry,
					last: changed.answer,
					status: "sampled",
					files: [
						{ path: "dirty file", change: "modified" },
						{ path: "new file", change: "added" },
						{ path: "removed", change: "removed" },
					],
				},
			],
		);
		const unchanged = await (await runtime.submit(branch.id, prompt("No changes"), context)).wait(context);
		assert.equal(unchanged.status, "done");
		await branch.waitForIdle(context);
		const failed = await (await runtime.submit(branch.id, prompt("Fail"), context)).wait(context);
		assert.equal(failed.status, "unanswered");
		await branch.waitForIdle(context);
		const after = (await branch.entries({}, 50, undefined, context)).items.filter((entry) =>
			TurnFilesEntry.is(entry),
		);
		assert.equal(after.length, 2);
		assert.deepEqual(after[0]?.data, {
			first: unchanged.entry,
			last: unchanged.answer,
			status: "sampled",
			files: [],
		});
		const fork = await branch.fork(after[0].id, { ownership: { kind: "ownerless" } }, context);
		const latest = await history.readTurnFiles(fork.id, {}, 1, undefined, context);
		assert.ok(latest?.next);
		assert.deepEqual(latest.items, [{ entry: after[0].id, source: branch.id, ...after[0].data }]);
		const older = await history.readTurnFiles(fork.id, {}, 50, latest.next, context);
		assert.equal(older?.items[0]?.last, changed.answer);
		assert.doesNotMatch(JSON.stringify([latest, older]), /Change files|Files updated/);
	},
);

void test(
	"a workspace removed during a turn produces an unavailable observation, not an empty change list",
	{ timeout: 10_000 },
	async (t) => {
		const started = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		t.after(() => finish.resolve());
		const { cwd, branch, runtime, history } = await workspace(t, [
			async () => {
				started.resolve();
				await finish.promise;
				return fauxAssistantMessage("Checkout was removed.");
			},
		]);
		const submission = await runtime.submit(branch.id, prompt("Observe removal"), context);
		await started.promise;
		await rm(cwd, { recursive: true, force: true });
		finish.resolve();
		const answer = await submission.wait(context);
		assert.equal(answer.status, "done");
		await branch.waitForIdle(context);
		const observation = (await history.readTurnFiles(branch.id, {}, 20, undefined, context))?.items[0];
		assert.deepEqual(observation, {
			entry: observation?.entry,
			source: branch.id,
			first: answer.entry,
			last: answer.answer,
			status: "unavailable",
			reason: "checkout-unavailable",
		});
		assert.ok(answer.answer !== undefined);
		assert.deepEqual(await history.turnFilesAt(branch.id, answer.answer, context), {
			...observation,
			checkout: cwd,
		});
	},
);

function prompt(text: string) {
	return { text, requestId: text, mode: "followUp" } as const;
}

async function workspace(t: TestContext, responses: Array<FauxResponseStep>) {
	const cwd = await mkdtemp(join(tmpdir(), "nest-turn-files-"));
	await git(cwd, "init", "-q");
	const faux = fauxProvider();
	faux.setResponses(responses);
	const models = createModels();
	models.setProvider(faux.provider);
	const registry = createRegistry();
	registry.install(branchRuntimeExtension);
	registry.install(createTurnFilesExtension(() => harness));
	registry.install(createBashExtension(() => harness, cwd));
	const harness = await Harness.open(
		new MemoryStorage(),
		{ models, registry, settings: { ...branchSettings, retry: { enabled: false } } },
		context,
	);
	t.after(async () => {
		await harness.close(context);
		await rm(cwd, { recursive: true, force: true });
	});
	const { id } = await new SessionCatalog(harness).createProjectSession(
		await resolveCheckout(cwd),
		{ model: { provider: "faux", modelId: "faux-1" } },
		context,
	);
	const branch = await harness.conversation(id, context);
	assert.ok(branch);
	harness.resume();
	return { cwd, branch, runtime: new BranchRuntime(harness), history: new ConversationHistory(harness) };
}
