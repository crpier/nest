// Exercise fork labels, model evidence, and manual precedence using an offline provider.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { openBackend, openNest } from "../src/backend.ts";
import { resolveCheckout } from "../src/project.ts";
import { InvalidBranchTitle } from "../src/session-catalog.ts";
import { git } from "./fixtures/git.ts";

void test(
	"a fork names itself once from its own first successful user message and keeps the label across restart",
	{ timeout: 8000 },
	async (t) => {
		const { options, faux } = await fixture(t);
		const evidence = new Array<unknown>();
		faux.setResponses([
			fauxAssistantMessage("Parent answer"),
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "fixture failure" }),
			fauxAssistantMessage("Fork answer"),
			(request) => {
				evidence.push(
					...request.messages.filter(({ role }) => role !== "system").map(({ content }) => content),
				);
				return fauxAssistantMessage("Compare SQLite WAL");
			},
			fauxAssistantMessage("Second fork answer"),
		]);
		let nest = await openNest(options);
		t.after(() => nest.close());
		const { root } = nest;
		assert.equal(await nest.sessions.setBranchTitle(root, "Not a fork", context), undefined);
		await nest.sessions.setTitle(root, "Storage design", context);
		const prompt = (branch: typeof root, text: string) =>
			nest.branches.submit(branch, { text, requestId: text, mode: "followUp" }, context);
		assert.equal((await (await prompt(root, "Inherited user message")).wait(context)).status, "done");
		let fork = await nest.branches.forkTip(root, { id: "fork" }, context);
		await until(async () => {
			fork = (await nest.branches.forkStatus(root, "fork", context)) ?? fork;
			return fork.status === "forked";
		});
		assert.ok(fork.status === "forked");
		const { branch } = fork;
		const read = () => nest.sessions.sessionTree(root, context);
		assert.equal((await read())?.branches[0]?.title, undefined);
		assert.notEqual((await (await prompt(branch, "Failed user input")).wait(context)).status, "done");
		assert.equal((await read())?.branches[0]?.title, undefined);
		assert.equal(
			(await (await prompt(branch, "Compare SQLite WAL for this fork")).wait(context)).status,
			"done",
		);
		await until(async () => (await read())?.branches[0]?.title === "Compare SQLite WAL");
		assert.deepEqual(evidence, ["Compare SQLite WAL for this fork"]);
		assert.equal((await (await prompt(branch, "Try another approach")).wait(context)).status, "done");
		await nest.close();
		nest = await openNest(options);
		assert.equal((await read())?.title, "Storage design");
		assert.equal((await read())?.branches[0]?.title, "Compare SQLite WAL");
		assert.equal(faux.getPendingResponseCount(), 0);
	},
);

void test(
	"a manual fork name wins both before dispatch and while the automatic result is in flight",
	{ timeout: 8000 },
	async (t) => {
		const { options, faux } = await fixture(t);
		const naming = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const backend = await openBackend(options.directory, options);
		const nest = backend.api;
		t.after(async () => {
			release.resolve();
			await backend.close();
		});
		faux.setResponses([
			fauxAssistantMessage("Named branch answer"),
			fauxAssistantMessage("Initially unnamed branch answer"),
			async () => {
				naming.resolve();
				await release.promise;
				return fauxAssistantMessage("Late name from model");
			},
		]);
		const { root } = nest;
		const first = await nest.branches.forkStart(root, { id: "first" }, context);
		const second = await nest.branches.forkStart(root, { id: "second" }, context);
		assert.ok(first.status === "forked" && second.status === "forked");
		await assert.rejects(
			async () => nest.sessions.setBranchTitle(first.branch, "A\nB", context),
			InvalidBranchTitle,
		);
		assert.deepEqual(await nest.sessions.setBranchTitle(first.branch, "  Chosen name  ", context), {
			branch: first.branch,
			title: "Chosen name",
		});
		for (const branch of [first.branch, second.branch]) {
			const prompt = await nest.branches.submit(
				branch,
				{ text: "Review this fork", requestId: "prompt", mode: "followUp" },
				context,
			);
			assert.equal((await prompt.wait(context)).status, "done");
		}
		await naming.promise;
		await nest.sessions.setBranchTitle(second.branch, "Keep my name", context);
		release.resolve();
		const tasks = () =>
			backend.harness.commit((tx) => tx.scanTasks({ kind: "nest.name-branch" }, 5), context);
		await until(async () => (await tasks()).items[0]?.state.status === "terminal");
		assert.deepEqual(
			(await tasks()).items.map(({ conversationId }) => conversationId),
			[second.branch],
		);
		const tree = await nest.sessions.sessionTree(second.branch, context);
		assert.equal(tree?.title, undefined);
		assert.deepEqual(
			tree?.branches.map(({ title }) => title),
			["Chosen name", "Keep my name"],
		);
		assert.equal(await nest.sessions.setBranchTitle(second.branch, null, context), null);
		assert.equal((await nest.sessions.sessionTree(root, context))?.branches[1]?.title, undefined);
	},
);

void test(
	"a fork's first successful Claude Code handoff can name it using the configured Nest model",
	{ timeout: 8000 },
	async (t) => {
		const { options, faux } = await fixture(t);
		const cwd = join(options.directory, "repo");
		const bin = join(options.directory, "bin");
		await Promise.all([mkdir(cwd), mkdir(bin)]);
		await git(cwd, "init", "-q");
		const cli = fileURLToPath(new URL("./fixtures/claude-cli.ts", import.meta.url));
		await writeFile(join(bin, "claude"), `#!/bin/sh\nexec '${process.execPath}' '${cli}' "$@"\n`, {
			mode: 0o700,
		});
		const previous = { PATH: process.env.PATH, NEST_CLAUDE_FIXTURE_LOG: process.env.NEST_CLAUDE_FIXTURE_LOG };
		t.after(() => {
			for (const [key, value] of Object.entries(previous)) {
				if (value === undefined) {
					delete process.env[key];
				} else {
					process.env[key] = value;
				}
			}
		});
		process.env.PATH = `${bin}${delimiter}${previous.PATH}`;
		process.env.NEST_CLAUDE_FIXTURE_LOG = join(options.directory, "claude-launches");
		const model = "claude-test-model";
		const text = "Compare the two migration plans";
		faux.setResponses([
			(request) => {
				assert.deepEqual(
					request.messages.filter(({ role }) => role !== "system").map(({ content }) => content),
					[text],
				);
				return fauxAssistantMessage("Compare Migration Plans");
			},
		]);
		const nest = await openNest({ ...options, claudeCodeModel: model });
		t.after(() => nest.close());
		const { id } = await nest.projects.createSession(
			await resolveCheckout(cwd),
			{ requestId: "project" },
			context,
		);
		const fork = await nest.branches.forkStart(id, { id: "fork" }, context);
		assert.ok(fork.status === "forked");
		const preview = await nest.branches.previewClaude(fork.branch, model, context);
		assert.ok(preview);
		await nest.branches.queueCommand(
			fork.branch,
			{ kind: "claude-code", id: "claude-turn", model, text, approval: preview.approval },
			context,
		);
		await until(
			async () =>
				(await nest.sessions.sessionTree(id, context))?.branches[0]?.title === "Compare Migration Plans",
		);
		assert.equal(faux.getPendingResponseCount(), 0);
	},
);

async function fixture(t: TestContext) {
	const directory = await mkdtemp(join(tmpdir(), "nest-branch-titles-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const faux = fauxProvider();
	const models = createModels();
	models.setProvider(faux.provider);
	return {
		faux,
		options: {
			directory,
			models,
			extensions: [],
			automaticBranchTitles: true,
			agent: { cwd: directory, model: { provider: "faux", modelId: "faux-1" } },
		},
	};
}

async function until(probe: () => Promise<boolean>) {
	for (let retry = 0; retry < 120; retry++) {
		if (await probe()) {
			return;
		}
		await delay(25);
	}
	assert.fail("Expected branch title state was not reached");
}
