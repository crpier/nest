// Snapshot operator-enabled workspace instructions and skills; never trust a repo by discovery alone.
import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import { defineExtension, defineTool, GenerationTask, hook, LiveDoc } from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";

import { loadedSkills } from "./prompt-entries.ts";
import type { LoadedSkill } from "./prompt-entries.ts";

type SkillSource = { name: string; description: string; path: string; userOnly?: boolean };
export type TrustedWorkspace = { checkout: string; skills?: ReadonlyArray<SkillSource> };
export type ResolveSkills = (cwd: string | undefined, names: ReadonlyArray<string>) => Array<LoadedSkill>;
type Workspace = {
	instructions?: string;
	skills: ReadonlyMap<string, { text: string; userOnly?: boolean }>;
	catalog?: string;
};

export class SkillRequestError extends Error {}

const maximumDocumentBytes = 64 * 1024;
const maximumWorkspaceBytes = 1024 * 1024;

/** Load only the authorized checkout's root AGENTS.md and its explicitly listed skills. */
export async function createWorkspaceGuidance(sources: ReadonlyArray<TrustedWorkspace>, context: Context) {
	const workspaces = new Map<string, Workspace>();
	for (const source of sources) {
		const checkout = await realpath(source.checkout);
		if (workspaces.has(checkout)) {
			throw new Error(`Duplicate trusted workspace: ${checkout}`);
		}
		const instructions = await readWorkspaceText(checkout, "AGENTS.md", context);
		const skills = new Map<string, { text: string; userOnly?: boolean }>();
		const catalog: Array<{ name: string; description: string }> = [];
		let loadedBytes = Buffer.byteLength(instructions ?? "");
		for (const skill of source.skills ?? []) {
			if (skills.has(skill.name) || !skill.name.trim() || !skill.description.trim()) {
				throw new Error(`Invalid or duplicate skill name: ${skill.name}`);
			}
			const text = await readWorkspaceText(checkout, skill.path, context);
			if (text === undefined) {
				throw new Error(`Enabled skill ${skill.name} is missing`);
			}
			loadedBytes +=
				Buffer.byteLength(text) + Buffer.byteLength(skill.name) + Buffer.byteLength(skill.description);
			if (loadedBytes > maximumWorkspaceBytes || skills.size >= 64) {
				throw new Error("Workspace guidance exceeds the enabled skill limit");
			}
			skills.set(skill.name, { text, userOnly: skill.userOnly });
			if (!skill.userOnly) {
				catalog.push({ name: skill.name, description: skill.description });
			}
		}
		workspaces.set(checkout, {
			instructions,
			skills,
			catalog: catalog.length ? JSON.stringify(catalog) : undefined,
		});
	}
	const loadSkill = defineTool({
		name: "load_skill",
		description: "Read one skill from the enabled skill catalog for this checkout. Use the exact skill name.",
		parameters: obj({ name: str({ minLength: 1 }) }),
		replay: "safe",
		outputLimits: { maxBytes: maximumDocumentBytes },
		execute: async ({ name }, api, context) => {
			const cwd = (await api.agent(context)).cwd;
			const skill = cwd === undefined ? undefined : workspaces.get(cwd)?.skills.get(name);
			return !skill || skill.userOnly
				? { isError: true, output: [{ type: "text", text: "Skill is not enabled for this checkout." }] }
				: { output: [{ type: "text", text: skill.text }] };
		},
	});
	const extension = defineExtension({
		name: "nest.workspace-guidance",
		tools: [...workspaces.values()].some(({ catalog }) => catalog !== undefined) ? [loadSkill] : [],
		hooks: [
			hook(GenerationTask, {
				async beforeRequest({ messages }, api, context) {
					const first = (await api.snapshot(LiveDoc, api.conversationId, context))?.run?.first;
					const entry = first === undefined ? undefined : await api.entry(first, context);
					if (!entry || entry.conversationId !== api.conversationId) {
						return;
					}
					const skills = loadedSkills(entry);
					if (skills) {
						const content = skills
							.map(({ name, text }) => `User-selected skill: ${name}\n\n${text}`)
							.join("\n\n");
						return { messages: [...messages, { role: "system", content, timestamp: 0 }] };
					}
				},
			}),
		],
		sections: [
			{
				key: "workspace_instructions",
				render: ({ agent }) =>
					agent.cwd === undefined ? undefined : workspaces.get(agent.cwd)?.instructions,
			},
			{
				key: "workspace_skills",
				render: ({ agent }) => {
					const workspace = agent.cwd === undefined ? undefined : workspaces.get(agent.cwd);
					return workspace?.catalog
						? `Load a listed skill with load_skill when it applies.\n${workspace.catalog}`
						: undefined;
				},
			},
		],
	});
	const resolveSkills: ResolveSkills = (cwd, names) => {
		const workspace = cwd === undefined ? undefined : workspaces.get(cwd);
		return names.map((name) => {
			const skill = workspace?.skills.get(name);
			if (!skill) {
				throw new SkillRequestError(`Skill ${JSON.stringify(name)} is not enabled for this checkout.`);
			}
			return { name, text: skill.text };
		});
	};
	return { extension, resolveSkills };
}

async function readWorkspaceText(
	checkout: string,
	path: string,
	context: Context,
): Promise<string | undefined> {
	const target = resolve(checkout, path);
	const within = relative(checkout, target);
	if (!within || isAbsolute(path) || within === ".." || within.startsWith("../")) {
		throw new Error("Workspace guidance must be a file inside the authorized checkout");
	}
	try {
		const actual = await realpath(target);
		if (actual !== target) {
			throw new Error("Workspace guidance cannot follow symlinks");
		}
		const file = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		try {
			const stat = await file.stat();
			if (!stat.isFile() || stat.size > maximumDocumentBytes) {
				throw new Error("Workspace guidance must be a regular text file of at most 64 KiB");
			}
			const buffer = Buffer.alloc(maximumDocumentBytes + 1);
			let length = 0;
			while (length < buffer.length) {
				context.abortSignal?.throwIfAborted();
				const result = await file.read(buffer, length, buffer.length - length, length);
				if (!result.bytesRead) {
					return new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, length));
				}
				length += result.bytesRead;
			}
			throw new Error("Workspace guidance grew beyond 64 KiB while opening it");
		} finally {
			await file.close();
		}
	} catch (error) {
		if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
			return undefined;
		}
		throw error;
	}
}
