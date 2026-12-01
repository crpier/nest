// Check library request IDs across concurrent creation, project opt-in, and reopen.
import assert from "node:assert/strict";
import { chmod, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { startDaemon } from "../src/daemon.ts";
import { resolveCheckout } from "../src/project.ts";
import { git } from "./fixtures/git.ts";

void test(
	"a shared creation retry does not create a new worktree after claims are enabled",
	{ timeout: 10_000 },
	async (t) => {
		const cwd = await mkdtemp(join(tmpdir(), "nest-shared-request-"));
		let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined;
		t.after(async () => {
			try {
				await daemon?.close();
			} finally {
				await rm(cwd, { recursive: true, force: true });
			}
		});
		const checkout = join(cwd, "original");
		await git(cwd, "init", "-q", "--template=", checkout);
		await git(
			checkout,
			"-c",
			"user.email=fixture@example.invalid",
			"-c",
			"user.name=Fixture",
			"commit",
			"--allow-empty",
			"-qm",
			"Initial",
		);
		const location = await resolveCheckout(checkout);
		const models = createModels();
		models.setProvider(fauxProvider().provider);
		const options = {
			directory: join(cwd, "state"),
			models,
			agent: { model: { provider: "faux", modelId: "faux-1" } },
			extensions: [],
		};
		daemon = await startDaemon(options);
		const request = { requestId: "one" };
		const base = { kind: "local", branch: "nest-base" } as const;
		await git(checkout, "branch", base.branch);
		await assert.rejects(
			daemon.projects.createSession(location, { ...request, base }, context),
			/shared checkout/,
		);
		assert.deepEqual(await daemon.sessions.projectSessions(location.project, context), []);
		const [first, concurrent] = await Promise.all([
			daemon.projects.createSession(location, request, context),
			daemon.projects.createSession(location, request, context),
		]);
		assert.deepEqual(concurrent, first);
		assert.equal(first.checkout, location.checkout);
		const child = await daemon.branches.forkStart(first.id, { id: "child" }, context);
		assert.equal(child.status, "forked");
		const title = { root: first.id, title: "Editor onboarding" };
		assert.deepEqual(await daemon.sessions.setTitle(child.branch, "  Editor onboarding  ", context), title);
		await daemon.projects.enableClaims(location, context);
		await daemon.close();
		daemon = await startDaemon(options);
		assert.deepEqual(await daemon.projects.createSession(location, request, context), first);
		assert.equal((await daemon.sessions.sessionTree(child.branch, context))?.title, title.title);
		const matches = [];
		for await (const hit of daemon.sessions.searchTitles("BOARD editor", context)) {
			matches.push(hit);
		}
		assert.deepEqual(matches, [title]);
		assert.equal(await daemon.sessions.setTitle(first.id, null, context), null);
		assert.equal((await daemon.sessions.searchTitles("editor", context).next()).done, true);
		assert.deepEqual(await daemon.sessions.projectSessions(location.project, context), [first]);
		const linked = join(cwd, "other");
		await git(checkout, "worktree", "add", "--quiet", "--detach", linked, "HEAD");
		await assert.rejects(
			daemon.projects.createSession(await resolveCheckout(linked), request, context),
			/another source checkout/,
		);
		assert.deepEqual(await daemon.sessions.projectSessions(location.project, context), [first]);
		await assert.rejects(
			daemon.projects.createSession(location, { ...request, base }, context),
			/without a worktree base/,
		);

		const provisionRequest = { requestId: "two", base };
		const provisioned = await daemon.projects.createSession(location, provisionRequest, context);
		await assert.rejects(
			daemon.projects.createSession(
				location,
				{ ...provisionRequest, base: { ...base, branch: "other" } },
				context,
			),
			/different worktree base/,
		);
		await daemon.close();
		await chmod(join(options.directory, "worktrees"), 0o755);
		daemon = await startDaemon(options);
		assert.deepEqual(await daemon.projects.createSession(location, provisionRequest, context), provisioned);
		await assert.rejects(
			daemon.projects.createSession(location, { requestId: "three" }, context),
			/private directory/,
		);
		await daemon.close();
		const dataDirectory = join(cwd, "data");
		daemon = await startDaemon({ ...options, dataDirectory });
		assert.deepEqual(await daemon.projects.createSession(location, provisionRequest, context), provisioned);
		const next = await daemon.projects.createSession(location, { requestId: "three" }, context);
		assert.ok(next.checkout.startsWith(`${await realpath(dataDirectory)}/worktrees/`));
		assert.equal((await resolveCheckout(next.checkout)).project, location.project);
	},
);
