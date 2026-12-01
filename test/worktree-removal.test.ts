// Verify explicit removal gates admissions, protects local files, and leaves the transcript.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { WorktreeUnavailable } from "../src/checkout-claims.ts";
import { startDaemon } from "../src/daemon.ts";
import { resolveCheckout } from "../src/project.ts";
import { git } from "./fixtures/git.ts";

void test(
	"explicit removal refuses claimed, edited, ignored, and hidden paths before removing a clean worktree",
	{ timeout: 10_000 },
	async (t) => {
		const directory = await mkdtemp(join(tmpdir(), "nest-remove-worktree-"));
		const original = join(directory, "repo");
		await mkdir(original);
		await git(original, "init", "--quiet");
		await writeFile(join(original, ".gitignore"), "ignored\n");
		await writeFile(join(original, "tracked.txt"), "original text\n");
		await git(original, "add", ".");
		await git(
			original,
			"-c",
			"user.name=Nest",
			"-c",
			"user.email=nest@example.invalid",
			"commit",
			"-m",
			"initial",
		);
		const host = fauxProvider();
		host.setResponses([fauxAssistantMessage("Retain this answer.")]);
		const models = createModels();
		models.setProvider(host.provider);
		const daemon = await startDaemon({
			directory: join(directory, "state"),
			models,
			agent: { model: { provider: "faux", modelId: "faux-1" } },
			extensions: [],
		});
		t.after(async () => {
			await daemon.close();
			await rm(directory, { recursive: true, force: true });
		});
		const location = await resolveCheckout(original);
		assert.deepEqual(await daemon.projects.enableClaims(location, context), { status: "enabled" });
		const session = await daemon.projects.createSession(location, { requestId: "create" }, context);
		const prompt = { text: "Write an answer", mode: "followUp", requestId: "before" } as const;
		assert.equal(
			(await (await daemon.branches.submit(session.id, prompt, context)).wait(context)).status,
			"done",
		);
		assert.deepEqual(await daemon.projects.removeWorktree(session.id, context), {
			status: "claimed",
			holder: session.id,
		});
		await daemon.settlement.request(session.id, "before-removal", context);
		for (let i = 0; i < 200; i++) {
			if ((await daemon.settlement.status(session.id, "before-removal", context))?.status === "settled") {
				break;
			}
			await delay(10, undefined, { signal: t.signal });
		}
		assert.deepEqual(await daemon.settlement.status(session.id, "before-removal", context), {
			status: "settled",
		});
		const tracked = join(session.checkout, "tracked.txt");
		await writeFile(tracked, "user edit\n");
		assert.deepEqual(await daemon.projects.removeWorktree(session.id, context), { status: "dirty" });
		assert.equal(await readFile(tracked, "utf8"), "user edit\n");
		await writeFile(tracked, "original text\n");
		const ignored = join(session.checkout, "ignored");
		await writeFile(ignored, "ignored output\n");
		assert.deepEqual(await daemon.projects.removeWorktree(session.id, context), { status: "dirty" });
		assert.equal(await readFile(ignored, "utf8"), "ignored output\n");
		await rm(ignored);
		await git(session.checkout, "update-index", "--assume-unchanged", "tracked.txt");
		await writeFile(tracked, "hidden user edit\n");
		assert.deepEqual(await daemon.projects.removeWorktree(session.id, context), { status: "dirty" });
		assert.equal(await readFile(tracked, "utf8"), "hidden user edit\n");
		await git(session.checkout, "update-index", "--no-assume-unchanged", "tracked.txt");
		await writeFile(tracked, "original text\n");
		await git(
			session.checkout,
			"-c",
			"user.name=Nest",
			"-c",
			"user.email=nest@example.invalid",
			"commit",
			"--allow-empty",
			"-qm",
			"Detached commit",
		);
		const detached = (await git(session.checkout, "rev-parse", "HEAD")).trim();
		assert.deepEqual(await daemon.projects.removeWorktree(session.id, context), {
			status: "unreferenced-commits",
		});
		assert.equal(await readFile(tracked, "utf8"), "original text\n");
		assert.equal((await daemon.settlement.inspect(session.id, context)).removal, null);
		await git(session.checkout, "branch", "keep-detached-work", detached);
		const removed = { status: "removed" } as const;
		assert.deepEqual(
			await Promise.all([
				daemon.projects.removeWorktree(session.id, context),
				daemon.projects.removeWorktree(session.id, context),
			]),
			[removed, removed],
		);
		assert.deepEqual(await daemon.projects.removeWorktree(session.id, context), removed);
		await assert.rejects(readFile(tracked, "utf8"), { code: "ENOENT" });
		assert.equal(await readFile(join(original, "tracked.txt"), "utf8"), "original text\n");
		assert.equal((await git(original, "rev-parse", "refs/heads/keep-detached-work")).trim(), detached);
		await assert.rejects(
			daemon.branches.submit(session.id, { ...prompt, requestId: "after" }, context),
			WorktreeUnavailable,
		);
		const history = await daemon.history.read(session.id, {}, 20, undefined, context);
		assert.match(JSON.stringify(history), /Retain this answer/);
		assert.deepEqual(await daemon.sessions.projectSessions(location.project, context), [
			{ id: session.id, checkout: session.checkout },
		]);
	},
);
