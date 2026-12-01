// Exercise targeted cancellation against real handed-off jobs with a faux model.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, Harness, MemoryStorage } from "@earendil-works/pi-durable";
import { bashDrainStatus, BashJobRuntime, createBashExtension } from "../src/bash-jobs.ts";
import { branchRuntimeExtension, branchSettings, BranchRuntime } from "../src/branch-runtime.ts";
import { resolveCheckout } from "../src/project.ts";
import { enableProjectClaims } from "../src/project-claim-policy.ts";
import { SessionCatalog } from "../src/session-catalog.ts";
import { git } from "./fixtures/git.ts";

void test(
	"cancel one Bash job by ID without stopping its sibling or duplicating the notice",
	{ timeout: 10_000 },
	async (t) => {
		const cwd = await mkdtemp(join(tmpdir(), "nest-cancel-bash-"));
		const provider = fauxProvider();
		provider.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("bash", { command: script("first") }),
					fauxToolCall("bash", { command: script("second") }),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("Both jobs handed off."),
			(request) => {
				assert.match(String(request.messages.at(-1)?.content), /^\[Bash job \d+\] Bash job was cancelled\.$/);
				return fauxAssistantMessage("Cancellation received.");
			},
			(request) => {
				assert.match(String(request.messages.at(-1)?.content), /second finished/);
				return fauxAssistantMessage("Other job finished.");
			},
		]);
		const models = createModels();
		models.setProvider(provider.provider);
		const registry = createRegistry();
		registry.install(branchRuntimeExtension);
		registry.install(createBashExtension(() => harness, cwd, 25));
		const harness = await Harness.open(
			new MemoryStorage(),
			{ models, registry, settings: branchSettings },
			context,
		);
		t.after(async () => {
			await writeFile(join(cwd, "first.release"), "");
			await writeFile(join(cwd, "second.release"), "");
			await harness.close(context);
			await rm(cwd, { recursive: true, force: true });
		});
		await git(cwd, "init", "-q");
		const location = await resolveCheckout(cwd);
		const { id } = await new SessionCatalog(harness).createProjectSession(
			location,
			{ model: { provider: "faux", modelId: "faux-1" } },
			context,
		);
		const branch = await harness.conversation(id, context);
		assert.ok(branch);
		const siblingBranch = await harness.createConversation({ ownership: { kind: "ownerless" } }, context);
		const branches = new BranchRuntime(harness);
		const jobs = new BashJobRuntime(harness);
		const first = await branches.submit(
			branch.id,
			{ text: "Start both", requestId: "start", mode: "followUp" },
			context,
		);
		assert.equal((await first.wait(context)).status, "done");
		await branch.waitForIdle(context);
		assert.deepEqual(await enableProjectClaims(harness, location.project, context), {
			status: "busy",
			session: branch.id,
		});
		const { items } = await harness.commit(
			(tx) => tx.scanTasks({ kind: "nest.bash-job", conversationId: branch.id }, 10),
			context,
		);
		assert.equal(items.length, 2);
		const cancelled = items.find(
			({ input }) =>
				!!input && typeof input === "object" && "command" in input && input.command === script("first"),
		);
		const sibling = items.find(({ id }) => id !== cancelled?.id);
		assert.ok(cancelled && sibling);
		const firstPid = Number(await readFile(join(cwd, "first.pid"), "utf8"));
		const secondPid = Number(await readFile(join(cwd, "second.pid"), "utf8"));
		assert.equal(await jobs.cancel(siblingBranch.id, cancelled.id, context), undefined);
		assert.doesNotThrow(() => process.kill(firstPid, 0));
		const expected = { state: "cancelled", message: "Bash job was cancelled." };
		assert.deepEqual(await jobs.cancel(branch.id, cancelled.id, context), expected);
		assert.deepEqual(await jobs.cancel(branch.id, cancelled.id, context), expected);
		assert.throws(() => process.kill(firstPid, 0), { code: "ESRCH" });
		assert.doesNotThrow(() => process.kill(secondPid, 0));
		assert.deepEqual((await jobs.list(branch.id, context))[sibling.id], { state: "running" });
		assert.equal(
			await harness.commit((tx) => bashDrainStatus(tx, branch.id, String(sibling.id)), context),
			"waiting",
		);
		await writeFile(join(cwd, "second.release"), "");
		await harness.waitForTask(sibling.id, context);
		await branch.waitForIdle(context);
		assert.equal(
			await harness.commit((tx) => bashDrainStatus(tx, branch.id, String(cancelled.id)), context),
			"drained",
		);
		assert.equal(
			await harness.commit((tx) => bashDrainStatus(tx, branch.id, String(sibling.id)), context),
			"drained",
		);
		assert.deepEqual(await enableProjectClaims(harness, location.project, context), { status: "enabled" });
		const history = await branch.entries({}, 50, undefined, context);
		const messages = history.items.flatMap((entry) => entry.model ?? []);
		assert.equal(
			messages.filter(
				(message) =>
					message.role === "user" && message.content === `[Bash job ${cancelled.id}] Bash job was cancelled.`,
			).length,
			1,
		);
		assert.ok(
			messages.some(
				(message) =>
					message.role === "assistant" && JSON.stringify(message.content).includes("Other job finished"),
			),
		);
	},
);

function script(name: "first" | "second") {
	return String.raw`printf '%s\n' "$BASHPID" > ${name}.pid; while [[ ! -e ${name}.release ]]; do sleep 0.02; done; printf '${name} finished'`;
}
