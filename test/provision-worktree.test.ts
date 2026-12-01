import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { TestContext } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { AgentDoc } from "@earendil-works/pi-durable";
import type { Harness } from "@earendil-works/pi-durable";
import { resolveCheckout } from "../src/project.ts";
import { SessionCatalog } from "../src/session-catalog.ts";
import { discoverDefaultBase, fetchWorktreeBase, resolveWorktreeBase } from "../src/worktree-base.ts";
import { worktreeMarker } from "../src/worktree-checkout.ts";
import { git } from "./fixtures/git.ts";
import {
	addPlannedWorktree,
	ensureWorktree,
	finishProvision,
	openProbe,
	planProvision,
	readProvision,
} from "./fixtures/provision-worktree.ts";

void test(
	"the default fetches the advertised branch without switching or updating the original checkout",
	{ timeout: 10_000 },
	async (t) => {
		const { original, upstream, directory, initial } = await clone(t);
		const latest = await commit(upstream, "Remote update", "latest\n");
		await git(original, "switch", "-qc", "in-progress");
		await writeFile(join(original, "tracked"), "dirty original\n");
		await writeFile(join(original, "untracked"), "keep this\n");
		const checkout = join(directory, "new checkout");
		const harness = await openProbe(join(directory, "nest.sqlite"));
		t.after(() => harness.close(context));
		const planned = await planProvision(harness, original, checkout);
		assert.equal(planned.phase, "planned");
		assert.deepEqual(await planProvision(harness, original, checkout), planned);
		assert.equal(await conversationCount(harness), 0);
		const session = await finishProvision(harness);
		const state = await readProvision(harness);
		assert.deepEqual(state?.plan?.base, {
			commit: latest,
			reason: "remote-default",
			remote: "origin",
			ref: "refs/heads/trunk",
		});
		assert.ok(state?.phase === "registered");
		assert.equal(state.session, session);
		const catalog = new SessionCatalog(harness);
		assert.deepEqual(await catalog.projectSessions(state.plan.project, context), [{ id: session, checkout }]);
		assert.equal((await catalog.sessionTree(session, context))?.root, session);
		assert.equal((await harness.snapshot(AgentDoc, session, context))?.cwd, checkout);
		assert.equal(await git(original, "branch", "--show-current"), "in-progress\n");
		assert.equal(await git(original, "rev-parse", "HEAD"), `${initial}\n`);
		assert.equal(await git(original, "rev-parse", "refs/remotes/origin/trunk"), `${initial}\n`);
		assert.equal(await readFile(join(original, "tracked"), "utf8"), "dirty original\n");
		assert.equal(await readFile(join(original, "untracked"), "utf8"), "keep this\n");
		assert.equal(await readFile(join(checkout, "tracked"), "utf8"), "latest\n");
		await assert.rejects(readFile(join(checkout, "untracked")), { code: "ENOENT" });
		assert.equal((await resolveCheckout(checkout)).project, (await resolveCheckout(original)).project);
	},
);

void test(
	"only the built-in default falls back; explicit overrides do not change saved settings",
	{ timeout: 10_000 },
	async (t) => {
		const directory = await workspace(t);
		const cwd = join(directory, "local");
		await initialize(cwd);
		const trunk = await commit(cwd, "Initial", "initial\n");
		await git(cwd, "switch", "-qc", "current");
		const head = await commit(cwd, "Current", "head\n");
		assert.deepEqual(await resolveWorktreeBase(cwd, "default", {}, context), {
			commit: head,
			reason: "local-only",
		});
		const saved = { kind: "local", branch: "trunk" } as const;
		assert.deepEqual(
			await resolveWorktreeBase(
				cwd,
				"override",
				{ saved, requested: { kind: "local", branch: "current" } },
				context,
			),
			{
				commit: head,
				reason: "explicit-local",
				ref: "refs/heads/current",
			},
		);
		assert.deepEqual(await resolveWorktreeBase(cwd, "saved", { saved }, context), {
			commit: trunk,
			reason: "explicit-local",
			ref: "refs/heads/trunk",
		});
		await assert.rejects(
			resolveWorktreeBase(
				cwd,
				"bad-request",
				{ saved, requested: { kind: "local", branch: "absent" } },
				context,
			),
			/rev-parse/,
		);
		await assert.rejects(
			resolveWorktreeBase(cwd, "bad-settings", { saved: { kind: "local", branch: "absent" } }, context),
			/rev-parse/,
		);
	},
);

void test(
	"failed remote lookup or fetch fails without using the local HEAD",
	{ timeout: 10_000 },
	async (t) => {
		const { directory, original, upstream } = await clone(t);
		const chosen = await discoverDefaultBase(original, context);
		assert.ok(chosen);
		assert.deepEqual(chosen, { remote: "origin", ref: "refs/heads/trunk" });
		await git(upstream, "branch", "alternate");
		assert.equal(
			(
				await resolveWorktreeBase(
					original,
					"explicit-remote",
					{ saved: { kind: "remote", remote: "origin", branch: "alternate" } },
					context,
				)
			).commit,
			(await git(upstream, "rev-parse", "alternate")).trimEnd(),
		);
		await assert.rejects(
			resolveWorktreeBase(
				original,
				"bad-remote",
				{ saved: { kind: "remote", remote: "origin", branch: "missing" } },
				context,
			),
			/couldn't find remote ref/,
		);
		// The default was verified. Make the remote unavailable before the fetch stage.
		await git(original, "remote", "set-url", "origin", join(directory, "missing-remote"));
		await assert.rejects(fetchWorktreeBase(original, chosen, "after-lookup", context), /fetch/);
		await assert.rejects(resolveWorktreeBase(original, "failed-lookup", {}, context), /ls-remote/);
		const harness = await openProbe(join(directory, "nest.sqlite"));
		t.after(() => harness.close(context));
		await assert.rejects(planProvision(harness, original, join(directory, "new")), /ls-remote/);
		assert.equal(await readProvision(harness), undefined);
	},
);

void test(
	"a single remote need not be origin; multiple remotes require an explicit choice",
	{ timeout: 10_000 },
	async (t) => {
		const { original, upstream, initial } = await clone(t);
		await git(original, "remote", "rename", "origin", "home");
		assert.deepEqual(await resolveWorktreeBase(original, "one", {}, context), {
			commit: initial,
			reason: "remote-default",
			remote: "home",
			ref: "refs/heads/trunk",
		});
		await git(original, "remote", "add", "origin", upstream);
		await assert.rejects(resolveWorktreeBase(original, "ambiguous", {}, context), /Multiple Git remotes/);
		const explicit = { kind: "remote", remote: "home", branch: "trunk" } as const;
		assert.deepEqual(await resolveWorktreeBase(original, "explicit", { requested: explicit }, context), {
			commit: initial,
			reason: "explicit-remote",
			remote: "home",
			ref: "refs/heads/trunk",
		});
	},
);

void test(
	"restart after Git creation adopts only the marked worktree and registers exactly one session",
	{ timeout: 15_000 },
	async (t) => {
		const { directory, original, upstream, initial } = await clone(t);
		const checkout = join(directory, "created before restart");
		const store = join(directory, "nest.sqlite");
		const worker = fork(
			new URL("./fixtures/provision-crash.ts", import.meta.url),
			[store, original, checkout],
			{
				stdio: ["ignore", "ignore", "inherit", "ipc"],
				execArgv: [],
			},
		);
		const exited = once(worker, "exit");
		let closeHarness: (() => Promise<void>) | undefined = undefined;
		t.after(async () => {
			worker.kill("SIGKILL");
			await exited;
			await closeHarness?.();
		});
		assert.equal(
			await Promise.race([
				once(worker, "message").then(([message]: Array<unknown>) => {
					assert.ok(typeof message === "string");
					return message;
				}),
				exited.then(([code, signal]) =>
					assert.fail(`Writer exited before creating the worktree: ${code} ${signal}`),
				),
			]),
			"worktree-created",
		);
		assert.equal(worker.kill("SIGKILL"), true);
		assert.equal((await exited)[1], "SIGKILL");
		await writeFile(join(checkout, "tracked"), "keep an edit made after creation\n");
		await writeFile(join(checkout, "untracked"), "keep this too\n");
		assert.notEqual(await commit(upstream, "Moved after crash", "newer\n"), initial);
		const harness = await openProbe(store);
		closeHarness = () => harness.close(context);
		const recovered = await readProvision(harness);
		assert.equal(recovered?.phase, "confirmed");
		assert.equal(await conversationCount(harness), 0);
		const id = await finishProvision(harness);
		assert.equal(await finishProvision(harness), id);
		assert.equal(await conversationCount(harness), 1);
		assert.equal((await harness.snapshot(AgentDoc, id, context))?.cwd, checkout);
		assert.equal(await git(checkout, "rev-parse", "HEAD"), `${initial}\n`);
		assert.equal(await readFile(join(checkout, "tracked"), "utf8"), "keep an edit made after creation\n");
		assert.equal(await readFile(join(checkout, "untracked"), "utf8"), "keep this too\n");
	},
);

void test(
	"an existing linked checkout at the exact base is not recovery evidence by itself",
	{ timeout: 10_000 },
	async (t) => {
		const directory = await workspace(t);
		const original = join(directory, "original");
		const checkout = join(directory, "occupied");
		await initialize(original);
		await commit(original, "Initial", "initial\n");
		const harness = await openProbe(join(directory, "nest.sqlite"));
		t.after(() => harness.close(context));
		await planProvision(harness, original, checkout);
		await git(
			original,
			"worktree",
			"add",
			"--quiet",
			"--detach",
			"--lock",
			"--reason",
			"user worktree",
			checkout,
			"HEAD",
		);
		await writeFile(join(checkout, "notes"), "do not remove\n");
		await assert.rejects(finishProvision(harness), /not the worktree created for this intent/);
		assert.equal(await conversationCount(harness), 0);
		assert.equal(await readFile(join(checkout, "notes"), "utf8"), "do not remove\n");
	},
);

void test("a confirmed checkout that was removed is not recreated", { timeout: 10_000 }, async (t) => {
	const directory = await workspace(t);
	const original = join(directory, "original");
	const checkout = join(directory, "removed");
	await initialize(original);
	await commit(original, "Initial", "initial\n");
	const harness = await openProbe(join(directory, "nest.sqlite"));
	t.after(() => harness.close(context));
	await planProvision(harness, original, checkout);
	await ensureWorktree(harness);
	await git(original, "worktree", "unlock", checkout);
	await git(original, "worktree", "remove", checkout);
	await assert.rejects(finishProvision(harness), /Confirmed worktree is missing/);
	await assert.rejects(realpath(checkout), { code: "ENOENT" });
	assert.equal(await conversationCount(harness), 0);
});

for (const files of ["populated", "missing"] as const) {
	void test(
		`an unconfirmed marked worktree with ${files} files is preserved but not registered`,
		{ timeout: 10_000 },
		async (t) => {
			const directory = await workspace(t);
			const original = join(directory, "original");
			const checkout = join(directory, "unconfirmed");
			const store = join(directory, "nest.sqlite");
			await initialize(original);
			const base = await commit(original, "Initial", "initial\n");
			const harness = await openProbe(store);
			try {
				const { plan } = await planProvision(harness, original, checkout);
				if (files === "populated") {
					await addPlannedWorktree(plan);
				} else {
					// Reproduce a Git registration with the right project, marker and HEAD but no checked-out files.
					await git(
						original,
						"worktree",
						"add",
						"--quiet",
						"--detach",
						"--no-checkout",
						"--lock",
						"--reason",
						worktreeMarker(plan.token),
						checkout,
						base,
					);
					await assert.rejects(readFile(join(checkout, "tracked")), { code: "ENOENT" });
					assert.equal(await git(checkout, "rev-parse", "HEAD"), `${base}\n`);
					assert.equal((await resolveCheckout(checkout)).project, plan.project);
				}
			} finally {
				await harness.close(context);
			}
			await writeFile(join(checkout, "notes"), "preserve after interruption\n");
			const reopened = await openProbe(store);
			t.after(() => reopened.close(context));
			await assert.rejects(finishProvision(reopened), /not confirmed/);
			assert.equal(await conversationCount(reopened), 0);
			assert.equal(await readFile(join(checkout, "notes"), "utf8"), "preserve after interruption\n");
		},
	);
}

function conversationCount(harness: Harness) {
	return harness.commit(async (tx) => (await tx.scanConversations({}, 10)).items.length, context);
}

async function workspace(t: TestContext) {
	const directory = await realpath(await mkdtemp(join(tmpdir(), "nest-worktree-")));
	t.after(() => rm(directory, { recursive: true, force: true }));
	return directory;
}

async function initialize(cwd: string) {
	await mkdir(cwd);
	await git(cwd, "init", "-q", "--template=", "-b", "trunk");
}

async function commit(cwd: string, title: string, content: string) {
	await writeFile(join(cwd, "tracked"), content);
	await git(cwd, "add", "tracked");
	await git(cwd, "-c", "user.name=Nest Test", "-c", "user.email=nest@example.test", "commit", "-qm", title);
	return (await git(cwd, "rev-parse", "HEAD")).trimEnd();
}

async function clone(t: TestContext) {
	const directory = await workspace(t);
	const original = join(directory, "original");
	const upstream = join(directory, "upstream");
	await initialize(upstream);
	const initial = await commit(upstream, "Initial", "initial\n");
	await git(directory, "clone", "-q", upstream, original);
	return { directory, initial, original, upstream };
}
