// Open the production delegation, admission, and settlement workers on a faux harness.
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import type { FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, Harness, MemoryStorage } from "@earendil-works/pi-durable";
import type { Storage } from "@earendil-works/pi-durable";
import { createBashExtension } from "../../src/bash-jobs.ts";
import { BranchRuntime, branchRuntimeExtension, branchSettings } from "../../src/branch-runtime.ts";
import { Delegation, delegationExtension } from "../../src/delegation.ts";
import { SessionCatalog } from "../../src/session-catalog.ts";
import { settlementExtension } from "../../src/session-settlement.ts";

export async function openDelegation(
	cwd: string,
	responses: Array<FauxResponseStep>,
	storage: Storage = new MemoryStorage(),
) {
	const provider = fauxProvider({ models: [{ id: "faux-1" }, { id: "faux-2" }] });
	provider.setResponses(responses);
	const models = createModels();
	models.setProvider(provider.provider);
	const registry = createRegistry();
	registry.install(branchRuntimeExtension);
	registry.install(settlementExtension);
	registry.install(delegationExtension);
	registry.install(createBashExtension(() => harness, cwd, 30));
	const harness = await Harness.open(
		storage,
		{ models, registry, settings: { ...branchSettings, retry: { enabled: false } } },
		context,
	);
	harness.resume();
	return {
		harness,
		catalog: new SessionCatalog(harness),
		branches: new BranchRuntime(harness),
		delegation: new Delegation(harness),
	};
}
