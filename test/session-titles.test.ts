// Exercise session naming through Durable and the daemon without network calls.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { BranchRuntime } from "../src/branch-runtime.ts";
import { openNest } from "../src/backend.ts";
import { startDaemon } from "../src/daemon.ts";
import { TitlePending } from "../src/session-titles.ts";

void test(
	"the third successful interactive turn across forks and reopen starts exactly one background title",
	{ timeout: 8000 },
	async (t) => {
		const { options, faux } = await fixture(t, "openai", true);
		const naming = Promise.withResolvers<{ model: string; evidence: string; count: number }>();
		const release = Promise.withResolvers<void>();
		faux.setResponses([
			fauxAssistantMessage("Parser returns source locations"),
			fauxAssistantMessage("Tests cover malformed syntax"),
			fauxAssistantMessage("Documentation explains parser errors"),
			async ({ messages }, opts, _state, model) => {
				opts?.signal?.addEventListener("abort", () => release.resolve(), { once: true });
				naming.resolve({
					model: model.id,
					evidence: JSON.stringify(messages),
					count: messages.filter(({ role }) => role === "user").length,
				});
				await release.promise;
				return fauxAssistantMessage("Parser Source Locations");
			},
			fauxAssistantMessage("Test coverage added"),
		]);
		let nest = await openNest(options);
		t.after(async () => {
			release.resolve();
			await nest.close();
		});
		const { root } = nest;
		await nest.branches.admitPrompt(
			root,
			{ requestId: "one", text: "Fix parser errors", mode: "followUp" },
			context,
		);
		await until(() => answered(nest.branches, root, "one"));
		let fork = await nest.branches.forkTip(root, { id: "fork" }, context);
		if (fork.status === "queued") {
			await until(async () => {
				fork = (await nest.branches.forkStatus(root, "fork", context)) ?? fork;
				return fork.status === "forked";
			});
		}
		assert.equal(fork.status, "forked");
		assert.equal(await nest.titles.status(root, undefined, context), undefined);
		await nest.close();
		nest = await openNest(options);
		const branch = fork.branch;
		await nest.branches.admitPrompt(
			branch,
			{ requestId: "two", text: "Test malformed syntax", mode: "followUp" },
			context,
		);
		await until(() => answered(nest.branches, branch, "two"));
		assert.equal(await nest.titles.status(root, undefined, context), undefined);
		await nest.branches.admitPrompt(
			root,
			{ requestId: "three", text: "Document parser errors", mode: "followUp" },
			context,
		);
		await until(async () => Boolean(await nest.titles.status(root, undefined, context)));
		const initial = await nest.titles.status(root, undefined, context);
		assert.ok(initial?.status === "queued" || initial?.status === "running", JSON.stringify(initial));
		const call = await naming.promise;
		assert.equal(call.model, "gpt-6-luna");
		assert.equal(call.count, 1);
		assert.match(call.evidence, /Fix parser/);
		assert.match(call.evidence, /returns source locations/);
		assert.match(call.evidence, /Test malformed syntax/);
		assert.match(call.evidence, /Document parser errors/);
		await nest.branches.admitPrompt(
			root,
			{ requestId: "four", text: "Add more tests", mode: "followUp" },
			context,
		);
		await until(() => answered(nest.branches, root, "four"));
		release.resolve();
		await until(async () => (await nest.titles.status(root, undefined, context))?.status === "named");
		await nest.close();
		nest = await openNest(options);
		assert.equal((await nest.sessions.sessionTree(root, context))?.title, "Parser Source Locations");
		assert.equal((await nest.titles.status(root, "nest.auto-title", context))?.status, "named");
		assert.equal(faux.getPendingResponseCount(), 0);
	},
);

void test(
	"refresh from a fork samples root and sibling outcomes once and picks the cheapest fitting catalog model",
	{ timeout: 8000 },
	async (t) => {
		const { options, faux } = await fixture(t, "faux", false);
		const daemon = await startDaemon(options);
		t.after(() => daemon.close());
		const { root, branches } = daemon;
		faux.setResponses([
			fauxAssistantMessage("Root conclusion"),
			fauxAssistantMessage("Left conclusion"),
			fauxAssistantMessage("Right conclusion"),
		]);
		await branches.admitPrompt(
			root,
			{ requestId: "root", text: "Root objective", mode: "followUp" },
			context,
		);
		await until(() => answered(branches, root, "root"));
		const left = await branches.forkTip(root, { id: "left" }, context);
		const right = await branches.forkTip(root, { id: "right" }, context);
		assert.equal(left.status, "forked");
		assert.equal(right.status, "forked");
		await branches.admitPrompt(
			left.branch,
			{ requestId: "fork", text: "Left alternative", mode: "followUp" },
			context,
		);
		await until(() => answered(branches, left.branch, "fork"));
		await branches.admitPrompt(
			right.branch,
			{ requestId: "fork", text: "Right alternative", mode: "followUp" },
			context,
		);
		await until(() => answered(branches, right.branch, "fork"));
		const naming = Promise.withResolvers<{ model: string; messages: string; count: number }>();
		const release = Promise.withResolvers<void>();
		t.after(() => release.resolve());
		faux.appendResponses([
			async ({ messages }, opts, _state, model) => {
				opts?.signal?.addEventListener("abort", () => release.resolve(), { once: true });
				naming.resolve({
					model: model.id,
					messages: JSON.stringify(messages),
					count: messages.filter(({ role }) => role === "user").length,
				});
				await release.promise;
				return fauxAssistantMessage("Compare Parser Alternatives");
			},
		]);
		const cli = promisify(execFile);
		const prefix = ["src/test-client.ts", "--state", options.directory, "--chat", String(left.branch)];
		const submitted = await cli(process.execPath, [...prefix, "/auto-name", "refresh"]);
		assert.match(submitted.stdout, /"status": "queued"/);
		const call = await naming.promise;
		assert.equal(call.model, "cheap");
		assert.equal(call.count, 1);
		for (const phrase of [
			"Root objective",
			"Root conclusion",
			"Left alternative",
			"Left conclusion",
			"Right alternative",
			"Right conclusion",
		]) {
			assert.equal(call.messages.split(phrase).length, 2, `${phrase} in ${call.messages}`);
		}
		await assert.rejects(daemon.titles.request(right.branch, "competing", context), TitlePending);
		assert.equal((await wire(daemon.socket, "/auto-name?requestId=nest.auto-title", "POST")).status, 400);
		assert.equal((await wire(daemon.socket, "/auto-name?requestId=competing", "POST")).status, 409);
		release.resolve();
		await until(async () => (await daemon.titles.status(root, "refresh", context))?.status === "named");
		assert.match(
			(await cli(process.execPath, [...prefix, "auto-name-status"])).stdout,
			/Compare Parser Alternatives/,
		);
		assert.equal(
			(await daemon.sessions.sessionTree(right.branch, context))?.title,
			"Compare Parser Alternatives",
		);
		assert.equal((await daemon.titles.request(root, "refresh", context))?.status, "named");
		assert.equal(faux.getPendingResponseCount(), 0);
	},
);

void test(
	"manual edits win against a running name and refresh skips existing manual titles",
	{ timeout: 8000 },
	async (t) => {
		const { options, faux } = await fixture(t, "faux", false);
		const nest = await openNest(options);
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		t.after(async () => {
			release.resolve();
			await nest.close();
		});
		const { root, titles } = nest;
		assert.equal((await titles.request(root, "empty", context))?.status, "queued");
		await until(async () => (await titles.status(root, "empty", context))?.status === "skipped");
		faux.setResponses([
			fauxAssistantMessage("Added bounds checks"),
			async (_request, _options) => {
				started.resolve();
				await release.promise;
				return fauxAssistantMessage("Bounds Checks");
			},
		]);
		await nest.branches.admitPrompt(
			root,
			{ requestId: "fix", text: "Fix array bounds", mode: "followUp" },
			context,
		);
		await until(() => answered(nest.branches, root, "fix"));
		await titles.request(root, "racing", context);
		await started.promise;
		await nest.sessions.setTitle(root, "My Manual Title", context);
		release.resolve();
		await until(async () => (await titles.status(root, "racing", context))?.status === "skipped");
		assert.deepEqual(await titles.status(root, "racing", context), {
			requestId: "racing",
			status: "skipped",
			reason: "manual-edit",
		});
		assert.equal((await nest.sessions.sessionTree(root, context))?.title, "My Manual Title");
		assert.deepEqual(await titles.request(root, "manual", context), {
			requestId: "manual",
			status: "skipped",
			reason: "manual-title",
		});
		assert.equal(faux.getPendingResponseCount(), 0);
	},
);

void test(
	"closing during dispatch does not replay the naming call on reopen",
	{ timeout: 8000 },
	async (t) => {
		const { options, faux } = await fixture(t, "faux", false);
		let nest = await openNest(options);
		t.after(() => nest.close());
		const { root } = nest;
		const started = Promise.withResolvers<void>();
		faux.setResponses([
			fauxAssistantMessage("Repaired the date format"),
			async (_request, opts) => {
				started.resolve();
				await delay(30_000, undefined, { signal: opts?.signal });
				return fauxAssistantMessage("Date Formatting Fix");
			},
			fauxAssistantMessage("Deliberate Retry Title"),
		]);
		await nest.branches.admitPrompt(
			root,
			{ requestId: "date", text: "Fix date formatting", mode: "followUp" },
			context,
		);
		await until(() => answered(nest.branches, root, "date"));
		await nest.titles.request(root, "once", context);
		await started.promise;
		await nest.close();
		nest = await openNest(options);
		await until(async () => (await nest.titles.status(root, "once", context))?.status === "failed");
		assert.deepEqual(await nest.titles.request(root, "once", context), {
			requestId: "once",
			status: "failed",
			reason: "interrupted",
		});
		assert.equal(faux.getPendingResponseCount(), 1);
		await nest.titles.request(root, "retry", context);
		await until(async () => (await nest.titles.status(root, "retry", context))?.status === "named");
		assert.equal((await nest.sessions.sessionTree(root, context))?.title, "Deliberate Retry Title");
	},
);

async function fixture(t: TestContext, provider: string, automaticTitles: boolean) {
	const directory = await mkdtemp(join(tmpdir(), "nest-names-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const faux = fauxProvider({
		provider,
		models: [
			{ id: "primary", cost: { input: 2, output: 8, cacheRead: 0, cacheWrite: 0 } },
			{ id: "cheap", cost: { input: 0.1, output: 1, cacheRead: 0, cacheWrite: 0 } },
			{ id: "too-small", contextWindow: 32 },
			...(provider === "openai"
				? [{ id: "gpt-6-luna", cost: { input: 1, output: 4, cacheRead: 0, cacheWrite: 0 } }]
				: []),
		],
	});
	const models = createModels();
	models.setProvider(faux.provider);
	return {
		faux,
		options: {
			directory,
			models,
			agent: { model: { provider, modelId: "primary" }, cwd: directory },
			automaticTitles,
			extensions: [],
		},
	};
}

async function answered(branches: BranchRuntime, branch: ConversationId, id: string) {
	return (await branches.lookupPrompt(branch, id, context))?.submission?.status === "done";
}

async function until(probe: () => Promise<boolean>) {
	for (let i = 0; i < 100; i++) {
		if (await probe()) {
			return;
		}
		await delay(20);
	}
	assert.fail("Expected Nest state was not reached");
}

async function wire(socketPath: string, path: string, method: string) {
	return new Promise<{ status: number | undefined }>((resolve, reject) => {
		const req = request({ socketPath, path, method }, (res) => {
			res.resume();
			res.on("end", () => resolve({ status: res.statusCode }));
		});
		req.on("error", reject);
		req.end();
	});
}
