// Verify claim opt-in, lazy acquisition, and worktree registration through the library.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { CheckoutClaimConflict } from "../src/checkout-claims.ts";
import { resolveCheckout } from "../src/project.ts";
import { enableProjectClaims } from "../src/project-claim-policy.ts";
import { SessionCatalog, WorktreeRequired } from "../src/session-catalog.ts";
import { WorktreeProvisioning } from "../src/worktree-provisioning.ts";
import { openAdmission } from "./fixtures/branch-admission.ts";
import { git } from "./fixtures/git.ts";

void test(
	"opt-in waits for existing branches, then first new admission claims the checkout for its session",
	{ timeout: 10_000 },
	async (t) => {
		const directory = await mkdtemp(join(tmpdir(), "nest-claims-"));
		t.after(() => rm(directory, { recursive: true, force: true }));
		const original = join(directory, "original");
		await mkdir(original);
		await git(original, "init", "-q");
		await git(
			original,
			"-c",
			"user.name=Nest",
			"-c",
			"user.email=nest@example.invalid",
			"commit",
			"--allow-empty",
			"-m",
			"Initial",
		);
		const location = await resolveCheckout(original);
		const started = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		const { harness, branches } = await openAdmission([
			async () => {
				started.resolve();
				await finish.promise;
				return fauxAssistantMessage("Existing work done.");
			},
			fauxAssistantMessage("Checkout claimed."),
			fauxAssistantMessage("Same session."),
			fauxAssistantMessage("Fresh checkout."),
		]);
		const release = () => finish.resolve();
		t.after(async () => {
			release();
			await harness.close(context);
		});
		const catalog = new SessionCatalog(harness);
		const model = { provider: "faux", modelId: "faux-1" };
		const first = await catalog.createProjectSession(location, { model }, context);
		const second = await catalog.createProjectSession(location, { model }, context);
		const child = await branches.forkStart(first.id, { id: "child" }, context);
		assert.ok(child.status === "forked");
		const fork = child.branch;
		const initial = await branches.submit(
			fork,
			{ text: "Existing", mode: "followUp", requestId: "existing" },
			context,
		);
		await started.promise;
		assert.deepEqual(await enableProjectClaims(harness, location.project, context), {
			status: "busy",
			session: first.id,
		});
		release();
		await initial.wait(context);
		const conversation = await harness.conversation(fork, context);
		assert.ok(conversation);
		await conversation.waitForIdle(context);
		assert.deepEqual(await enableProjectClaims(harness, location.project, context), { status: "enabled" });
		await assert.rejects(catalog.createProjectSession(location, { model }, context), WorktreeRequired);
		assert.equal((await catalog.projectSessions(location.project, context)).length, 2);

		const prompt = { text: "New", mode: "followUp", requestId: "new" } as const;
		const [winner, loser] = await Promise.allSettled([
			branches.submit(second.id, prompt, context),
			branches.submit(fork, prompt, context),
		]);
		assert.equal(winner.status, "fulfilled");
		assert.equal(loser.status, "rejected");
		assert.ok(winner.status === "fulfilled");
		await winner.value.wait(context);
		await assert.rejects(branches.submit(fork, prompt, context), {
			name: "Error",
			message: new CheckoutClaimConflict(second.id).message,
			holder: second.id,
		});
		const retry = await branches.submit(
			fork,
			{ text: "Existing", mode: "followUp", requestId: "existing" },
			context,
		);
		assert.equal(retry.id, initial.id);

		const sibling = await branches.forkStart(second.id, { id: "sibling" }, context);
		assert.ok(sibling.status === "forked");
		await (await branches.submit(sibling.branch, prompt, context)).wait(context);
		const provision = new WorktreeProvisioning(harness);
		await provision.plan({ id: "fresh", original, checkout: join(directory, "fresh"), model }, context);
		const fresh = await provision.register("fresh", context);
		await (await branches.submit(fresh, prompt, context)).wait(context);
	},
);
