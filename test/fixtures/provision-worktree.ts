// Exercise one durable provisioning request across fixture processes.
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { applyWorktree } from "../../src/worktree-checkout.ts";
import type { WorktreePlan } from "../../src/worktree-checkout.ts";
import { WorktreeProvisioning } from "../../src/worktree-provisioning.ts";

const id = "fixture-worktree";

export function openProbe(path: string) {
	return openNodeSqliteStorage(path).then((storage) =>
		Harness.open(storage, { models: createModels(), registry: createRegistry() }, context),
	);
}

export function planProvision(harness: Harness, original: string, checkout: string) {
	return new WorktreeProvisioning(harness).plan({ id, original, checkout }, context);
}

export function addPlannedWorktree(plan: WorktreePlan) {
	return applyWorktree(plan, "planned", context);
}

export function readProvision(harness: Harness) {
	return new WorktreeProvisioning(harness).status(id, context);
}

export function ensureWorktree(harness: Harness) {
	return new WorktreeProvisioning(harness).confirm(id, context);
}

export function finishProvision(harness: Harness) {
	return new WorktreeProvisioning(harness).register(id, context);
}
