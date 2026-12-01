// Exercise the actual interpreter and nested Durable Bash tool with a faux model.
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, Harness, MemoryStorage } from "@earendil-works/pi-durable";
import type { Storage } from "@earendil-works/pi-durable";
import { createBashExtension } from "../../src/bash-jobs.ts";
import { createMontyExtension } from "../../src/monty.ts";

export function pythonCall(code: string) {
	return fauxAssistantMessage([fauxToolCall("python", { code })], { stopReason: "toolUse" });
}

export async function openMonty(
	cwd: string,
	python: string,
	responses: Array<FauxResponseStep>,
	storage: Storage = new MemoryStorage(),
) {
	const faux = fauxProvider();
	faux.setResponses(responses);
	const models = createModels();
	models.setProvider(faux.provider);
	const registry = createRegistry();
	registry.install(createBashExtension(() => harness, cwd, 5));
	registry.install(createMontyExtension(python));
	const harness = await Harness.open(storage, { models, registry }, context);
	const root = await harness.root(context, {
		agent: { cwd, model: { provider: "faux", modelId: "faux-1" } },
	});
	harness.resume();
	return { harness, root };
}
