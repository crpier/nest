// Verify external runs through Nest's real CLI, disposable Git checkouts, and a fake executable.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { git } from "./fixtures/git.ts";

void test("external Claude receipts bind exact requests, account for tokens, and never retry", async (t) => {
	const { invoke, launches, checkout, state } = await setup(t);
	const one = invoke(["run", "example", "--model", "claude-test-model", "--cwd", checkout], "first");
	const finished = await one.done;
	assert.equal(finished.code, 0, finished.stderr);
	const receipt = JSON.parse(finished.stdout);
	assert.equal(receipt.status, "completed");
	assert.equal(receipt.answer, `Read ${checkout} for first`);
	assert.equal(receipt.checkout, checkout);
	assert.equal(receipt.head, (await git(checkout, "rev-parse", "HEAD")).trim());
	assert.equal(receipt.branch, "fixture");
	assert.deepEqual(receipt.usage, {
		uncachedInput: 500,
		cacheRead: 8000,
		cacheWrite: 1500,
		output: 100,
		totalInput: 10_000,
	});
	assert.match(finished.stderr, /working/);
	assert.equal((await stat(join(state, "claude-runs", "example", "receipt.json"))).mode & 0o777, 0o600);
	assert.equal((await invoke(["status", "example"]).done).stdout, finished.stdout);
	const run = ["run", "example", "--model", "claude-test-model", "--cwd", checkout];
	assert.equal((await invoke(run, "first").done).stdout, finished.stdout);
	assert.equal((await invoke(run, "different").done).code, 1);
	assert.equal((await invoke(["status", "../example"]).done).code, 1);
	assert.equal(await launches(), 1);
});

void test("different IDs run concurrently; Stop and a lost launcher cannot imply success or replay", async (t) => {
	const { invoke, launches, checkout, log } = await setup(t);
	const run = (id: string, prompt: string) =>
		invoke(["run", id, "--model", "claude-test-model", "--cwd", checkout], prompt);
	const one = run("stopped", "hold");
	await one.activity;
	assert.match((await invoke(["status", "stopped"]).done).stdout, /"status": "running"/);
	assert.equal((await run("stopped", "hold").done).code, 1);
	assert.equal((await run("other", "complete").done).code, 0);
	one.child.kill("SIGTERM");
	assert.equal((await one.done).code, 130);
	assert.match((await invoke(["status", "stopped"]).done).stdout, /"status": "interrupted"/);
	const lost = run("lost", "hold");
	await lost.activity;
	const pid = Number((await readFile(log, "utf8")).trim().split("\n").at(-1));
	try {
		lost.child.kill("SIGKILL");
		await lost.done;
		const readers = await Promise.all(Array.from({ length: 5 }, () => invoke(["status", "lost"]).done));
		for (const reader of readers) {
			assert.equal(reader.code, 0, reader.stderr);
			assert.match(reader.stdout, /"status": "interrupted"/);
		}
		assert.equal((await run("lost", "hold").done).code, 130);
		assert.equal(await launches(), 3);
	} finally {
		process.kill(pid, "SIGKILL");
	}
});

void test("oversized and failed native results never disclose raw diagnostics", async (t) => {
	const { invoke, checkout } = await setup(t);
	for (const prompt of ["bad", "fail", "api-error", "local-command"]) {
		const result = await invoke(["run", prompt, "--model", "claude-test-model", "--cwd", checkout], prompt)
			.done;
		assert.equal(result.code, 1);
		assert.match(result.stdout, /"status": "failed"/);
		assert.doesNotMatch(result.stdout + result.stderr, /private (diagnostic|error)|x{100}|"answer"/);
	}
});

void test("slash-prefixed briefs reach Claude and final results retain only the permission denial count", async (t) => {
	const { invoke, checkout } = await setup(t);
	const result = await invoke(["run", "slash", "--model", "claude-test-model", "--cwd", checkout], "/compact")
		.done;
	assert.equal(result.code, 0, result.stderr);
	const receipt = JSON.parse(result.stdout);
	assert.equal(receipt.answer, `Read ${checkout} for /compact`);
	assert.equal(receipt.permissionDenials, 1);
	assert.doesNotMatch(result.stdout + result.stderr, /private denial detail/);
});

void test("Stop kills a TERM-resistant member of Claude's group after the leader exits", async (t) => {
	const { invoke, checkout, log } = await setup(t);
	const run = invoke(["run", "group", "--model", "claude-test-model", "--cwd", checkout], "descendant");
	await run.activity;
	const pid = Number((await readFile(`${log}.descendant`, "utf8")).trim());
	try {
		run.child.kill("SIGTERM");
		assert.equal((await run.done).code, 130);
		const state = await readFile(`/proc/${pid}/stat`, "utf8").catch(() => undefined);
		// Linux can keep the process as a zombie until its new parent reaps it.
		if (state !== undefined) {
			assert.match(state, /^\d+ \(.+\) Z /u);
		}
	} finally {
		try {
			process.kill(pid, "SIGKILL");
		} catch {
			// Already reaped.
		}
	}
});

async function setup(t: TestContext) {
	const directory = await mkdtemp(join(tmpdir(), "nest-claude-"));
	t.after(() => rm(directory, { force: true, recursive: true }));
	const checkout = join(directory, "repo");
	const state = join(directory, "state");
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
	const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
	await writeFile(join(bin, "claude"), `#!/bin/sh\nexec '${process.execPath}' '${fixture}' "$@"\n`, {
		mode: 0o700,
	});
	return {
		checkout,
		state,
		log,
		launches: async () => (await readFile(log, "utf8")).trim().split("\n").length,
		invoke(args: Array<string>, input = "") {
			const child = spawn(process.execPath, [cli, "claude", ...args, "--state", state], {
				env: { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH}`, NEST_CLAUDE_FIXTURE_LOG: log },
				stdio: "pipe",
			});
			let stdout = "";
			let stderr = "";
			child.stdout.setEncoding("utf8").on("data", (text: string) => {
				stdout += text;
			});
			let markActivity: () => void;
			const activity = new Promise<void>((done) => {
				markActivity = done;
			});
			child.stderr.setEncoding("utf8").on("data", (text: string) => {
				stderr += text;
				if (stderr.includes("Claude Code is working.")) {
					markActivity();
				}
			});
			child.stdin.end(input);
			const done = once(child, "close").then(([code]) => {
				markActivity();
				return { code, stdout, stderr };
			});
			return { child, done, activity };
		},
	};
}
