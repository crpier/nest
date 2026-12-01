// Verify that trusted guidance and catalog membership follow the checkout, not the parent transcript.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { getSystemMessageText } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, Harness, MemoryStorage } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { openNest } from "../src/backend.ts";
import { BranchRuntime, branchRuntimeExtension, branchSettings } from "../src/branch-runtime.ts";
import { startDaemon } from "../src/daemon.ts";
import { delegationExtension } from "../src/delegation.ts";
import { resolveCheckout } from "../src/project.ts";
import { SessionCatalog } from "../src/session-catalog.ts";
import { createWorkspaceGuidance } from "../src/workspace-guidance.ts";
import { git } from "./fixtures/git.ts";

const instructions = "Trusted root instructions: use local tests.";
const skill = { name: "review", description: "Check a patch before committing", path: "review.md" };
const skillText = "The loaded skill body is distinct from the catalog.";
const cli = fileURLToPath(new URL("../src/test-client.ts", import.meta.url));
const exec = promisify(execFile);
type TestRuntime = { close?: () => Promise<void> };

void test(
	"a delegate receives trusted instructions and the catalog, but not skills loaded by its spawner",
	{ timeout: 10_000 },
	async (t) => {
		const directory = await mkdtemp(join(tmpdir(), "nest-guidance-"));
		const trusted = join(directory, "trusted");
		const untrusted = join(directory, "untrusted");
		for (const checkout of [trusted, untrusted]) {
			await mkdir(checkout);
			await git(checkout, "init", "--quiet");
		}
		await writeFile(join(trusted, "AGENTS.md"), instructions);
		await writeFile(join(trusted, skill.path), skillText);
		await writeFile(join(untrusted, "AGENTS.md"), "Untrusted workspace marker");
		const received = Promise.withResolvers<void>();
		const seen: Array<string> = [];
		const afterDelegation: FauxResponseStep = (request) => {
			const last = request.messages.at(-1);
			if (last?.role === "toolResult") {
				assert.match(JSON.stringify(last), /Subagent \d+ started/);
				seen.push("spawned");
				return fauxAssistantMessage("Spawn acknowledged.");
			}
			assert.equal(last?.content, "Review the patch independently");
			assert.match(JSON.stringify(request.messages), /Trusted root instructions/);
			assert.match(JSON.stringify(request.messages), /Check a patch before committing/);
			assert.doesNotMatch(JSON.stringify(request.messages), /loaded skill body|tampered guidance/);
			seen.push("delegate");
			return fauxAssistantMessage("Independent finding.");
		};
		const faux = fauxProvider();
		faux.setResponses([
			(request) => {
				assert.match(JSON.stringify(request.messages), /Trusted root instructions/);
				assert.match(JSON.stringify(request.messages), /Check a patch before committing/);
				assert.doesNotMatch(JSON.stringify(request.messages), /loaded skill body|tampered guidance/);
				return fauxAssistantMessage([fauxToolCall("load_skill", { name: "review" })], {
					stopReason: "toolUse",
				});
			},
			(request) => {
				assert.match(JSON.stringify(request.messages.at(-1)), /loaded skill body/);
				return fauxAssistantMessage([fauxToolCall("delegate", { brief: "Review the patch independently" })], {
					stopReason: "toolUse",
				});
			},
			afterDelegation,
			afterDelegation,
			(request) => {
				assert.match(String(request.messages.at(-1)?.content), /Independent finding/);
				received.resolve();
				return fauxAssistantMessage("Result received.");
			},
			(request) => {
				assert.doesNotMatch(
					JSON.stringify(request.messages),
					/Untrusted workspace marker|Trusted root instructions|Check a patch before committing/,
				);
				return fauxAssistantMessage([fauxToolCall("load_skill", { name: "review" })], {
					stopReason: "toolUse",
				});
			},
			(request) => {
				assert.match(JSON.stringify(request.messages.at(-1)), /not enabled for this checkout/);
				assert.doesNotMatch(JSON.stringify(request.messages), /loaded skill body/);
				seen.push("untrusted");
				return fauxAssistantMessage("No authorized skill here.");
			},
		]);
		const models = createModels();
		models.setProvider(faux.provider);
		const registry = createRegistry();
		registry.install(branchRuntimeExtension);
		registry.install(delegationExtension);
		registry.install(
			(await createWorkspaceGuidance([{ checkout: trusted, skills: [skill] }], context)).extension,
		);
		await writeFile(join(trusted, "AGENTS.md"), "tampered guidance after host startup");
		const harness = await Harness.open(
			new MemoryStorage(),
			{ models, registry, settings: branchSettings },
			context,
		);
		t.after(async () => {
			await harness.close(context);
			await rm(directory, { recursive: true, force: true });
		});
		const agent = { model: { provider: "faux", modelId: "faux-1" } };
		const catalog = new SessionCatalog(harness);
		const parent = await catalog.createProjectSession(await resolveCheckout(trusted), agent, context);
		const other = await catalog.createProjectSession(await resolveCheckout(untrusted), agent, context);
		const branches = new BranchRuntime(harness);
		harness.resume();
		const submission = await branches.submit(
			parent.id,
			{ mode: "followUp", requestId: "review", text: "Review this change" },
			context,
		);
		assert.equal((await submission.wait(context)).status, "done");
		await received.promise;
		const checked = await branches.submit(
			other.id,
			{ mode: "followUp", requestId: "outside", text: "Verify no access" },
			context,
		);
		assert.equal((await checked.wait(context)).status, "done");
		assert.deepEqual(seen.sort(), ["delegate", "spawned", "untrusted"]);
	},
);

void test(
	"the socket forces only explicitly selected skills and hides user-only skills from the model loader",
	{ timeout: 10_000 },
	async (t) => {
		const directory = await mkdtemp(join(tmpdir(), "nest-skill-selection-"));
		const runtime: TestRuntime = {};
		t.after(async () => {
			try {
				await runtime.close?.();
			} finally {
				await rm(directory, { recursive: true, force: true });
			}
		});
		const retro = {
			name: "retro",
			description: "CATALOG_ONLY_IF_MODEL_LOADABLE",
			path: "retro.md",
			userOnly: true,
		};
		await writeFile(join(directory, retro.path), "PRIVATE_RETRO_BODY");
		await writeFile(join(directory, skill.path), skillText);
		const model = fauxProvider();
		const models = createModels();
		models.setProvider(model.provider);
		model.setResponses([
			({ messages }) => {
				assert.equal(messages.at(-1)?.content, "/skill:retro is pasted text");
				assert.match(JSON.stringify(messages), /Check a patch before committing/);
				assert.doesNotMatch(JSON.stringify(messages), /PRIVATE_RETRO_BODY|CATALOG_ONLY_IF_MODEL_LOADABLE/);
				return fauxAssistantMessage([fauxToolCall("load_skill", { name: "retro" })], {
					stopReason: "toolUse",
				});
			},
			({ messages }) => {
				assert.match(JSON.stringify(messages.at(-1)), /Skill is not enabled for this checkout/);
				assert.doesNotMatch(JSON.stringify(messages), /PRIVATE_RETRO_BODY/);
				return fauxAssistantMessage("Model loading denied.");
			},
			({ messages }) => {
				assert.ok(
					messages.some(
						(message) =>
							message.role === "user" && message.content === "/nest-inspect Explain what happened.",
					),
				);
				const last = messages.at(-1);
				assert.equal(last?.role, "system");
				assert.match(
					getSystemMessageText(last),
					/User-selected skill: retro[\s\S]*PRIVATE_RETRO_BODY[\s\S]*User-selected skill: review/,
				);
				assert.match(JSON.stringify(messages), /# Nest Inspect/);
				return fauxAssistantMessage("Both selected skills loaded.");
			},
			({ messages }) => {
				assert.doesNotMatch(JSON.stringify(messages), /PRIVATE_RETRO_BODY|# Nest Inspect/);
				return fauxAssistantMessage("No skill carried over.");
			},
		]);
		const daemon = await startDaemon({
			directory: join(directory, "state"),
			models,
			agent: { cwd: directory, model: { provider: "faux", modelId: "faux-1" } },
			extensions: [],
			trustedWorkspaces: [{ checkout: directory, skills: [retro, skill] }],
		});
		runtime.close = daemon.close;
		const signal = AbortSignal.timeout(8000);
		async function run(...args: Array<string>) {
			return (await exec(process.execPath, [cli, "--state", join(directory, "state"), ...args], { signal }))
				.stdout;
		}
		async function send(...args: Array<string>) {
			const id = (await run("send", ...args)).trim();
			for (;;) {
				const status = await run("submission", id);
				if (status.includes('"status": "done"')) {
					return;
				}
				assert.doesNotMatch(status, /unanswered/);
			}
		}
		await assert.rejects(run("send", "--skill", "missing", "invalid", "Should not run."), {
			code: 1,
			stderr: /Skill "missing" is not enabled/,
		});
		await send("literal", "/skill:retro is pasted text");
		await send("--skill", "retro", "--skill", "review", "forced", "/nest-inspect Explain what happened.");
		await send("later", "This is a fresh turn.");
		assert.equal(model.getPendingResponseCount(), 0);
	},
);

void test(
	"an admitted skill survives SQLite reopen even if the catalog no longer enables it",
	{ timeout: 10_000 },
	async (t) => {
		const directory = await mkdtemp(join(tmpdir(), "nest-pinned-skill-"));
		const runtime: TestRuntime = {};
		t.after(async () => {
			try {
				await runtime.close?.();
			} finally {
				await rm(directory, { recursive: true, force: true });
			}
		});
		await writeFile(join(directory, skill.path), skillText);
		const guidance = await createWorkspaceGuidance([{ checkout: directory, skills: [skill] }], context);
		const faux = fauxProvider();
		const models = createModels();
		models.setProvider(faux.provider);
		const agent = { cwd: directory, model: { provider: "faux", modelId: "faux-1" } };
		const registry = createRegistry();
		registry.install(branchRuntimeExtension);
		registry.install(guidance.extension);
		const harness = await Harness.open(
			await openNodeSqliteStorage(join(directory, "nest.sqlite")),
			{ models, registry, settings: branchSettings },
			context,
		);
		const prompt = { text: "Read the pinned skill.", requestId: "queued-skill", loadSkills: [skill.name] };
		let receipt;
		try {
			const root = await harness.root(context, { agent });
			const branches = new BranchRuntime(harness, guidance.resolveSkills);
			await assert.rejects(
				branches.admitPrompt(root.id, { ...prompt, mode: "steer" }, context),
				/only be loaded on a follow-up/,
			);
			await assert.rejects(
				branches.admitPrompt(
					root.id,
					{ ...prompt, loadSkills: [skill.name, skill.name], mode: "followUp" },
					context,
				),
				/distinct skills/,
			);
			receipt = await branches.admitPrompt(root.id, { ...prompt, mode: "followUp" }, context);
		} finally {
			await harness.close(context);
		}
		await writeFile(join(directory, skill.path), "CHANGED AFTER ADMISSION");
		faux.setResponses([
			({ messages }) => {
				assert.match(JSON.stringify(messages), /The loaded skill body is distinct/);
				assert.doesNotMatch(JSON.stringify(messages), /CHANGED AFTER ADMISSION/);
				return fauxAssistantMessage("Used the pinned skill.");
			},
		]);
		const nest = await openNest({ directory, models, agent, extensions: [] });
		runtime.close = nest.close;
		assert.deepEqual(
			await nest.branches.admitPrompt(nest.root, { ...prompt, mode: "followUp" }, context),
			receipt,
		);
		const submission = await nest.branches.submit(nest.root, { ...prompt, mode: "followUp" }, context);
		assert.equal((await submission.wait(context)).status, "done");
		await assert.rejects(
			nest.branches.admitPrompt(
				nest.root,
				{ ...prompt, requestId: "not-accepted", mode: "followUp" },
				context,
			),
			/is not enabled/,
		);
	},
);

void test("trusted guidance cannot read an external path through a skill name or symlink", async (t) => {
	const directory = await mkdtemp(join(tmpdir(), "nest-guidance-escape-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const checkout = join(directory, "checkout");
	await mkdir(checkout);
	await writeFile(join(directory, "outside.md"), "Outside");
	await symlink(join(directory, "outside.md"), join(checkout, "link.md"));
	await assert.rejects(
		createWorkspaceGuidance([{ checkout, skills: [{ ...skill, path: "../outside.md" }] }], context),
		/inside the authorized checkout/,
	);
	await assert.rejects(
		createWorkspaceGuidance([{ checkout, skills: [{ ...skill, path: "link.md" }] }], context),
		/cannot follow symlinks/,
	);
});
