// Bring exact model metadata into the pinned ChatGPT adapter without importing transport or credentials.
import { randomUUID } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Model } from "@earendil-works/pi-ai";
import { OpenAIResponsesCompatSchema } from "@earendil-works/pi-ai/providers/compat-schema";
import {
	ModelCostSchema,
	ModelInputLimitsSchema,
	ModelInputModalitySchema,
	ModelPromptCacheSchema,
	ThinkingLevelMapSchema,
} from "@earendil-works/pi-ai/providers/model-schema";
import { arr, bool, compile, int, lit, obj, opt, str } from "@earendil-works/pi-schema";

type ChatModel = Model<"openai-responses">;
const catalogUrl = "https://pi.dev/api/models/providers/openai";
const officialBase = "https://api.openai.com/v1";
const maxCatalogBytes = 512 * 1024;
const modelSchema = obj(
	{
		id: str({ minLength: 1, maxLength: 200 }),
		name: str({ minLength: 1, maxLength: 200 }),
		type: opt(lit("chat")),
		provider: lit("openai"),
		api: lit("openai-responses"),
		baseUrl: lit(officialBase),
		contextWindow: int({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
		maxTokens: int({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
		reasoning: bool(),
		input: arr(ModelInputModalitySchema, { minItems: 1, maxItems: 2, uniqueItems: true }),
		inputLimits: opt(ModelInputLimitsSchema),
		thinkingLevelMap: opt(ThinkingLevelMapSchema),
		promptCache: opt(ModelPromptCacheSchema),
		compat: opt(OpenAIResponsesCompatSchema),
		cost: ModelCostSchema,
	},
	{ open: true },
);
const modelValidator = compile(modelSchema);
const cachedModelsValidator = compile(arr(modelSchema, { maxItems: 512 }));

/** Restore previously imported models and ask Pi for the one explicit ID missing from the built-in list. */
export async function loadChatGPTCatalog(
	directory: string,
	missingId: string | undefined,
): Promise<Array<ChatModel>> {
	const path = join(directory, "chatgpt-models.json");
	const models = await readCache(path);
	if (missingId === undefined) {
		return models;
	}
	const selection = await fetchModel(missingId).catch(() => ({ status: "unavailable" }) as const);
	if (selection.status === "unavailable") {
		return models;
	}
	const next = models.filter(({ id }) => id !== missingId);
	if (selection.status === "found") {
		next.push(selection.model);
	}
	await writeCache(path, next);
	return next;
}

async function fetchModel(id: string): Promise<{ status: "found"; model: ChatModel } | { status: "absent" }> {
	const response = await fetch(catalogUrl, {
		credentials: "omit",
		redirect: "error",
		signal: AbortSignal.timeout(5000),
	});
	if (!response.ok || !response.body) {
		throw new Error("Pi model catalog could not be read");
	}
	const reader = response.body.getReader();
	const chunks: Array<Uint8Array> = [];
	let size = 0;
	try {
		for (;;) {
			const part = await reader.read();
			if (part.done) {
				break;
			}
			size += part.value.byteLength;
			if (size > maxCatalogBytes) {
				throw new Error("Pi model catalog exceeds the size limit");
			}
			chunks.push(part.value);
		}
	} finally {
		await reader.cancel();
	}
	const value: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		throw new Error("Pi model catalog must be keyed by ID");
	}
	const pair = Object.entries(value).find(([key]) => key === id);
	if (!pair) {
		return { status: "absent" };
	}
	const candidate: unknown = pair[1];
	if (!modelValidator.check(candidate) || candidate.id !== id) {
		throw new Error("Pi model definition is incompatible with the pinned ChatGPT adapter");
	}
	return { status: "found", model: projectModel(candidate) };
}

async function readCache(path: string): Promise<Array<ChatModel>> {
	try {
		const value: unknown = JSON.parse(await readFile(path, "utf8"));
		return cachedModelsValidator.check(value) ? value.map(projectModel) : [];
	} catch {
		return [];
	}
}

async function writeCache(path: string, models: Array<ChatModel>): Promise<void> {
	const temporary = `${path}.${randomUUID()}.tmp`;
	try {
		await writeFile(temporary, JSON.stringify(models), { mode: 0o600, flag: "wx" });
		await rename(temporary, path);
	} finally {
		await rm(temporary, { force: true });
	}
}

function projectModel(model: ChatModel): ChatModel {
	const {
		id,
		name,
		provider,
		api,
		baseUrl,
		contextWindow,
		maxTokens,
		reasoning,
		input,
		inputLimits,
		thinkingLevelMap,
		promptCache,
		compat,
		cost,
	} = model;
	// Catalog data cannot set headers or bring a new transport into this authenticated provider.
	return {
		id,
		name,
		type: "chat",
		provider,
		api,
		baseUrl,
		contextWindow,
		maxTokens,
		reasoning,
		input,
		inputLimits,
		thinkingLevelMap,
		promptCache,
		compat,
		cost,
	};
}
