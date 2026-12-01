// Run the standalone CLI against a disposable Unix-socket daemon using a faux provider.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { lstat, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { startDaemon } from "../src/daemon.ts";
import { git } from "./fixtures/git.ts";

const cli = fileURLToPath(new URL("../src/test-client.ts", import.meta.url));
const exec = promisify(execFile);

void test("the test client reports a missing daemon without creating state or starting it", async (t) => {
	const top = await mkdtemp(join(await realpath(tmpdir()), "nest-no-daemon-"));
	t.after(() => rm(top, { recursive: true, force: true }));
	const state = join(top, "missing");
	await assert.rejects(exec(process.execPath, [cli, "--state", state, "view"]), {
		code: 1,
		stderr: /Start it separately/,
	});
	await assert.rejects(lstat(state), { code: "ENOENT" });
});

void test(
	"/loop configures and stops one branch over the socket without a model call",
	{ timeout: 7000 },
	async (t) => {
		const directory = await mkdtemp(join(await realpath(tmpdir()), "nest-loop-client-"));
		const models = createModels();
		const model = fauxProvider();
		models.setProvider(model.provider);
		const options = {
			directory,
			models,
			agent: { model: { provider: "faux", modelId: "faux-1" } },
			extensions: [],
		};
		let daemon = await startDaemon(options);
		t.after(async () => {
			await daemon.close();
			await rm(directory, { recursive: true, force: true });
		});
		async function run(...args: Array<string>) {
			return (await exec(process.execPath, [cli, "--state", directory, ...args])).stdout;
		}
		assert.match(await run("/loop", "status"), /"status": "off"/);
		await assert.rejects(run("/loop", "9s", "Too short"), { code: 2 });
		const initial = await run("/loop", "5m", "Check local progress");
		assert.match(initial, /"intervalMs": 300000/);
		assert.match(initial, /"status": "waiting"/);
		const fork = await run("fork", "isolate", "start");
		const child = /"branch": (\d+)/.exec(fork)?.[1];
		assert.ok(child);
		assert.match(await run("--chat", child, "/loop", "status"), /"status": "off"/);
		assert.match(await run("--chat", child, "/loop", "10m", "Check branch progress"), /"intervalMs": 600000/);
		await daemon.close();
		daemon = await startDaemon(options);
		assert.equal(await run("/loop", "status"), initial);
		assert.match(await run("/loop", "stop"), /"status": "off"/);
		assert.match(await run("--chat", child, "/loop", "status"), /"status": "waiting"/);
		assert.equal(model.state.callCount, 0);
	},
);

void test("/goal uses the branch controls over the private socket", { timeout: 8000 }, async (t) => {
	const directory = await mkdtemp(join(await realpath(tmpdir()), "nest-goal-client-"));
	const models = createModels();
	const model = fauxProvider();
	models.setProvider(model.provider);
	model.setResponses([fauxAssistantMessage("An unfinished turn.")]);
	const daemon = await startDaemon({
		directory,
		models,
		agent: { model: { provider: "faux", modelId: "faux-1" } },
		extensions: [],
	});
	t.after(async () => {
		await daemon.close();
		await rm(directory, { recursive: true, force: true });
	});
	async function run(...args: Array<string>) {
		return (await exec(process.execPath, [cli, "--state", directory, ...args])).stdout;
	}
	assert.match(await run("/goal"), /"status": "off"/);
	await assert.rejects(run("/goal", "--max-turns", "0", "Inspect fixture"), { code: 2 });
	assert.match(await run("/goal", "--max-turns", "1", "Inspect fixture"), /"maxTurns": 1/);
	let status = "";
	for (let attempt = 0; attempt < 8; attempt++) {
		status = await run("/goal", "status");
		if (status.includes("budget-limited")) {
			break;
		}
	}
	assert.match(status, /"status": "budget-limited"/);
	assert.match(await run("/goal", "clear"), /"status": "off"/);
	assert.equal(model.state.callCount, 1);
});

void test(
	"the test client can recover ordered command and not-run prompt receipts",
	{ timeout: 8000 },
	async (t) => {
		const directory = await mkdtemp(join(await realpath(tmpdir()), "nest-client-commands-"));
		const models = createModels();
		const model = fauxProvider({ models: [{ id: "primary" }, { id: "alternate" }] });
		models.setProvider(model.provider);
		const began = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		model.setResponses([
			async (_request, options) => {
				options?.signal?.addEventListener("abort", () => release.resolve(), { once: true });
				began.resolve();
				await release.promise;
				return fauxAssistantMessage("Prior work finished.");
			},
		]);
		const daemon = await startDaemon({
			directory,
			models,
			agent: { model: { provider: "faux", modelId: "primary" } },
			extensions: [],
		});
		t.after(async () => {
			release.resolve();
			await daemon.close();
			await rm(directory, { recursive: true, force: true });
		});
		async function run(...args: Array<string>) {
			return (await exec(process.execPath, [cli, "--state", directory, ...args])).stdout;
		}
		assert.match(await run("/model"), /"modelId": "primary"/);
		await run("send", "first", "Existing work");
		await began.promise;
		assert.match(await run("/compact-here", "compact"), /"status": "queued"/);
		assert.match(await run("/model", "switch", "faux", "alternate"), /"status": "queued"/);
		assert.match(await run("send", "after", "Keep this draft"), /^held-/);
		models.setProvider(fauxProvider({ models: [{ id: "primary" }] }).provider);
		release.resolve();
		let status = "";
		for (let attempt = 0; attempt < 8; attempt++) {
			status = await run("prompt", "after");
			if (status.includes("not-run")) {
				break;
			}
		}
		assert.match(status, /"state": "not-run"/);
		assert.match(status, /"switchRequestId": "switch"/);
		assert.match(status, /"text": "Keep this draft"/);
		assert.match(await run("model-switch-status", "switch"), /"reason": "model-unavailable"/);
		assert.match(await run("compact-here-status", "compact"), /"status": "empty"/);
		assert.match(await run("/model"), /"modelId": "primary"/);
	},
);

void test(
	"the test client reconnects, navigates forks, and stops a turn over the existing socket",
	{ timeout: 12_000 },
	async (t) => {
		const directory = await mkdtemp(join(await realpath(tmpdir()), "nest-test-client-"));
		const models = createModels();
		const model = fauxProvider({ tokensPerSecond: 55, tokenSize: { min: 1, max: 1 } });
		const answer = `First answer: ${"done ".repeat(65).trim()}`;
		model.setResponses([fauxAssistantMessage(answer), fauxAssistantMessage("Second answer ".repeat(1500))]);
		models.setProvider(model.provider);
		const { provider, id: modelId } = model.getModel();
		const daemon = await startDaemon({
			directory,
			models,
			agent: { model: { provider, modelId }, cwd: directory },
			extensions: [],
		});
		t.after(async () => {
			try {
				await daemon.close();
			} finally {
				await rm(directory, { recursive: true, force: true });
			}
		});
		const base = [cli, "--state", directory, "--chat", String(daemon.root)];
		const signal = AbortSignal.timeout(9500);
		async function run(...args: Array<string>) {
			return (await exec(process.execPath, [...base, ...args], { signal })).stdout;
		}
		const initial = watch(t, base);
		await initial.waitFor(/"busy":false/);
		const receipt = (await run("send", "one", "First request")).trim();
		assert.match(receipt, /^[1-9]\d*$/);
		await initial.waitFor(/"text":"First/);
		await initial.disconnect();
		assert.equal((await run("send", "one", "First request")).trim(), receipt);
		let final: string;
		for (;;) {
			final = await run("submission", receipt);
			if (final.includes('"status": "done"')) {
				break;
			}
			assert.doesNotMatch(final, /unanswered/);
		}
		const latest = /"answer": (\d+)/.exec(final)?.[1];
		assert.ok(latest);
		const recoveredPrompt = await run("prompt", "one");
		assert.match(recoveredPrompt, /"state": "answered"/);
		assert.match(recoveredPrompt, new RegExp(`"id": ${receipt},`));
		assert.match(recoveredPrompt, new RegExp(`"answer": ${latest}\\s*\\}`));
		const later = watch(t, base);
		await later.waitFor(/"latestEntry":\d+,"busy":false/);
		const recovered = await run("view");
		assert.ok(recovered.includes(answer));
		assert.equal(recovered.match(/First request/g)?.length, 1);
		assert.ok((await run("history", String(Number(latest) + 1))).includes(answer));
		assert.doesNotMatch(await run("view", latest), /First answer:/);
		await assert.rejects(run("fork", "bad", "999999"), {
			code: 1,
			stderr: /Fork point refused: not-visible/,
		});
		const second = (await run("send", "two", "Stop this turn")).trim();
		await later.waitFor(/"text":"Second/);
		const historical = await run("fork", "historical/🌱", latest);
		const child = /"branch": (\d+)/.exec(historical)?.[1];
		assert.ok(child);
		assert.equal(await run("fork-status", "historical/🌱"), historical);
		assert.equal(await run("fork", "historical/🌱", latest), historical);
		const tree = await run("tree");
		assert.match(tree, new RegExp(`"id": ${child},`));
		async function readChild(id: string, command: string) {
			return (await exec(process.execPath, [cli, "--state", directory, "--chat", id, command], { signal }))
				.stdout;
		}
		assert.equal(await readChild(child, "tree"), tree);
		assert.ok((await readChild(child, "view")).includes(answer));
		assert.doesNotMatch(await readChild(child, "view"), /Stop this turn/);
		const blank = await run("fork", "from-start", "start");
		const blankId = /"branch": (\d+)/.exec(blank)?.[1];
		assert.ok(blankId);
		assert.doesNotMatch(await readChild(blankId, "view"), /First request|First answer/);
		assert.match(await run("fork", "queued-a", "tip"), /"status": "queued"/);
		assert.match(await run("cancel-fork", "queued-a"), /"reason": "requested"/);
		assert.match(await run("fork", "queued-b", "tip"), /"status": "queued"/);
		assert.equal(await run("stop"), "stopped\n");
		assert.match(await run("fork-status", "queued-b"), /"reason": "turn-did-not-complete"/);
		const stopped = await run("submission", second);
		assert.match(stopped, /"status": "unanswered"/);
		assert.match(stopped, /"reason": "aborted"/);
		assert.match(await run("prompt", "two"), /"state": "stopped"/);
		await later.disconnect();
	},
);

void test(
	"the test client enables worktrees only when the project is idle",
	{ timeout: 12_000 },
	async (t) => {
		const top = await mkdtemp(join(await realpath(tmpdir()), "nest-client-project-"));
		const checkout = join(top, "project & files");
		await git(top, "init", "--quiet", "--template=", checkout);
		await git(
			checkout,
			"-c",
			"user.name=Fixture",
			"-c",
			"user.email=fixture@example.invalid",
			"commit",
			"--quiet",
			"--allow-empty",
			"-m",
			"Initial",
		);
		const savedBase = await git(checkout, "rev-parse", "HEAD");
		await git(checkout, "branch", "nest-base");
		await git(
			checkout,
			"-c",
			"user.name=Fixture",
			"-c",
			"user.email=fixture@example.invalid",
			"commit",
			"--quiet",
			"--allow-empty",
			"-m",
			"Later",
		);
		const defaultBase = await git(checkout, "rev-parse", "HEAD");
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const model = fauxProvider();
		model.setResponses([
			async () => {
				started.resolve();
				await release.promise;
				return fauxAssistantMessage("Done waiting.");
			},
		]);
		const models = createModels();
		models.setProvider(model.provider);
		const { provider, id: modelId } = model.getModel();
		const directory = join(top, "state");
		const options = { directory, models, agent: { model: { provider, modelId } }, extensions: [] };
		let daemon = await startDaemon(options);
		t.after(async () => {
			release.resolve();
			await daemon.close();
			await rm(top, { recursive: true, force: true });
		});
		const signal = AbortSignal.timeout(9000);
		const base = [cli, "--state", directory];
		async function run(...args: Array<string>) {
			return (await exec(process.execPath, [...base, ...args], { signal })).stdout;
		}
		assert.match(await run("project", "list", checkout), /"chats": \[\]/);
		assert.match(await run("project", "policy", checkout), /"mode": "shared"/);
		const shared = await run("project", "new", checkout, "shared/🌱");
		assert.ok(shared.includes(checkout));
		const session = /"id": (\d+)/.exec(shared)?.[1];
		assert.ok(session);
		await run("--chat", session, "send", "busy-prompt", "Wait briefly.");
		await started.promise;
		await assert.rejects(run("project", "enable-worktrees", checkout), {
			code: 1,
			stderr: new RegExp(`Project is busy \\(session ${session}\\)`),
		});
		assert.match(await run("project", "policy", checkout), /"mode": "shared"/);
		assert.match(await run("--chat", session, "fork", "after-work", "tip"), /"status": "queued"/);
		release.resolve();
		for (;;) {
			const result = await run("--chat", session, "fork-status", "after-work");
			if (result.includes('"status": "forked"')) {
				break;
			}
			assert.match(result, /"status": "queued"/);
		}
		assert.match(await run("project", "enable-worktrees", checkout), /"mode": "worktree"/);
		assert.equal(await run("project", "new", checkout, "shared/🌱"), shared);
		await run("project", "base", checkout, "local", "missing-branch");
		await assert.rejects(run("project", "new", checkout, "worktree"), { code: 1, stderr: /HTTP 422/ });
		await run("project", "base", checkout, "local", "nest-base");
		assert.match(await run("project", "policy", checkout), /"branch": "nest-base"/);
		const linked = await run("project", "new", checkout, "worktree");
		assert.ok(linked.includes(join(directory, "worktrees") + "/"));
		const worktree = /"checkout": "([^"]+)"/.exec(linked)?.[1];
		assert.ok(worktree);
		assert.equal(await git(worktree, "rev-parse", "HEAD"), savedBase);
		await daemon.close();
		daemon = await startDaemon(options);
		const policy = await run("project", "policy", worktree);
		assert.match(policy, /"mode": "worktree"/);
		assert.match(policy, /"branch": "nest-base"/);
		await run("project", "base", worktree, "auto");
		assert.match(await run("project", "policy", checkout), /"base": null/);
		assert.equal(await run("project", "new", checkout, "worktree"), linked);
		const automatic = await run("project", "new", checkout, "automatic");
		const automaticPath = /"checkout": "([^"]+)"/.exec(automatic)?.[1];
		assert.ok(automaticPath);
		assert.equal(await git(automaticPath, "rev-parse", "HEAD"), defaultBase);
		assert.equal(await git(worktree, "rev-parse", "HEAD"), savedBase);
		const listing = await run("project", "list", worktree);
		assert.ok(listing.includes(checkout) && listing.includes(worktree) && listing.includes(automaticPath));
		assert.equal(listing.match(/"id":/g)?.length, 3);
	},
);

function watch(t: TestContext, base: Array<string>) {
	const child = spawn(process.execPath, [...base, "watch"], { stdio: ["ignore", "pipe", "inherit"] });
	const exit = once(child, "exit");
	t.after(async () => {
		child.kill("SIGKILL");
		await exit;
	});
	let text = "";
	let pending: { pattern: RegExp; ready: () => void } | undefined;
	child.stdout.setEncoding("utf8");
	child.stdout.on("data", (chunk: string) => {
		text += chunk;
		if (pending?.pattern.test(text)) {
			pending.ready();
			pending = undefined;
		}
	});
	return {
		waitFor(pattern: RegExp): Promise<void> {
			if (pattern.test(text)) {
				return Promise.resolve();
			}
			const ready = Promise.withResolvers<void>();
			pending = { pattern, ready: ready.resolve };
			return Promise.race([
				ready.promise,
				exit.then(() => {
					throw new Error("Watch exited before the expected frame");
				}),
			]);
		},
		async disconnect() {
			child.kill("SIGINT");
			assert.deepEqual(await exit, [null, "SIGINT"]);
		},
	};
}
