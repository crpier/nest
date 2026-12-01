import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import type { Conversation } from "@earendil-works/pi-durable";
import { BashJobs } from "../src/bash-jobs.ts";
import { openMonty, pythonCall } from "./fixtures/monty.ts";

const python = process.env.NEST_TEST_MONTY_PYTHON;
const skip =
	python === undefined ? "Set NEST_TEST_MONTY_PYTHON to a Python with pydantic-monty 1.7.0" : false;

void test(
	"foreground Python consumes Bash results, stays in the checkout, and never hands Bash off",
	{ skip, timeout: 10_000 },
	async (t) => {
		assert.ok(python);
		const cwd = await workspace(t);
		const code = `result = bash('sleep 0.1; printf first > marker; cat marker')
assert result['ok']
assert 'first' in result['output']
assert not bash('exit 7')['ok']
try:
    open('marker').read()
except OSError:
    print('no direct filesystem')
print(bash('cat marker; echo second')['output'])`;
		const { harness, root } = await openMonty(cwd, python, [pythonCall(code), fauxAssistantMessage("Done.")]);
		t.after(() => harness.close(context));
		const turn = await root.submit({ type: "input", content: "Run Python" }, context);
		assert.equal((await turn.wait(context)).status, "done");
		const result = await toolText(root);
		assert.match(result, /no direct filesystem/);
		assert.match(result, /firstsecond/);
		assert.equal(await readFile(join(cwd, "marker"), "utf8"), "first");
		assert.equal(await harness.snapshot(BashJobs, root.id, context), undefined);
	},
);

void test(
	"Stop during a nested Bash call prevents the script from making its next call",
	{ skip, timeout: 10_000 },
	async (t) => {
		assert.ok(python);
		const cwd = await workspace(t);
		const code = "bash('echo $$ > pid; exec sleep 60')\nbash('touch continued')";
		const { harness, root } = await openMonty(cwd, python, [pythonCall(code)]);
		t.after(() => harness.close(context));
		await root.submit({ type: "input", content: "Run Python" }, context);
		let pid: number | undefined;
		while (!pid) {
			pid = await readFile(join(cwd, "pid"), "utf8").then(Number, () => undefined);
			if (!pid) {
				await delay(10, undefined, { signal: t.signal });
			}
		}
		await root.abort(context);
		await root.waitForIdle(context);
		assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
		await assert.rejects(readFile(join(cwd, "continued")), { code: "ENOENT" });
		assert.equal(await harness.snapshot(BashJobs, root.id, context), undefined);
	},
);

for (const position of ["before SQLite", "after SQLite"] as const) {
	void test(
		`writer kill ${position} never reruns Python or its nested calls`,
		{ skip, timeout: 10_000 },
		async (t) => {
			assert.ok(python);
			const cwd = await workspace(t);
			const child = fork(new URL("./fixtures/monty-crash.ts", import.meta.url), [cwd, python, position], {
				stdio: ["ignore", "ignore", "inherit", "ipc"],
				execArgv: [],
			});
			const exit = once(child, "exit");
			t.after(async () => {
				child.kill("SIGKILL");
				await exit;
			});
			const [message] = await Promise.race([
				once(child, "message"),
				exit.then(() => assert.fail("Writer exited before the checkpoint")),
			]);
			assert.equal(message, "reached");
			assert.equal(child.kill("SIGKILL"), true);
			await exit;
			const storage = await openNodeSqliteStorage(join(cwd, "durable.sqlite"));
			const { harness, root } = await openMonty(cwd, python, [fauxAssistantMessage("Recovered.")], storage);
			t.after(() => harness.close(context));
			await root.waitForIdle(context);
			assert.equal(await readFile(join(cwd, "effects"), "utf8"), "first\n");
			const result = await toolText(root);
			assert.match(result, /Python did not resume/);
			assert.match(
				result,
				position === "after SQLite" ? /saved result.*\n.*\nfirst-output/ : /no confirmed result/,
			);
		},
	);
}

async function workspace(t: TestContext) {
	const cwd = await mkdtemp(join(tmpdir(), "nest-monty-"));
	t.after(() => rm(cwd, { recursive: true, force: true }));
	return cwd;
}

async function toolText(root: Conversation) {
	const history = await root.entries({}, 30, undefined, context);
	return history.items
		.filter(({ kind }) => kind === "pi.tool-result")
		.flatMap(({ model }) => model ?? [])
		.flatMap((message) => (message.role === "toolResult" ? message.content : []))
		.flatMap((content) => (content.type === "text" ? [content.text] : []))
		.join("\n");
}
