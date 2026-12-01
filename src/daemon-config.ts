// Load only the operator's daemon defaults, never configuration from a checkout.
import { readFile } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { compile, lit, obj, opt, str, union } from "@earendil-works/pi-schema";
import { claudeModelPattern } from "./branch-claude.ts";
import { cacheWarmingSettings } from "./cache-warming.ts";
import { mcpServersSchema, validateMcpServers } from "./mcp-config.ts";

const config = compile(
	obj({
		provider: opt(union([lit("chatgpt"), lit("anthropic"), lit("github-copilot")])),
		model: opt(str({ pattern: String.raw`\S` })),
		cwd: opt(str({ minLength: 1 })),
		cacheWarming: opt(cacheWarmingSettings),
		mcpServers: opt(mcpServersSchema),
		claudeCodeModel: opt(str({ pattern: claudeModelPattern })),
	}),
);

/** Return no defaults when config is absent; reject unreadable or invalid config without leaking its contents. */
export async function readDaemonConfig(path: string) {
	const text = await readFile(path, "utf8").catch((error: unknown) => {
		if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
			return undefined;
		}
		throw new Error("Cannot read Nest daemon configuration");
	});
	if (text === undefined) {
		return {};
	}
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		throw new Error("Invalid Nest daemon configuration");
	}
	if (!config.check(value) || (value.cwd !== undefined && !isAbsolute(value.cwd))) {
		throw new Error("Invalid Nest daemon configuration");
	}
	if (value.mcpServers !== undefined) {
		validateMcpServers(value.mcpServers);
	}
	return value;
}
