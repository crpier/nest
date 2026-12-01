// Dispatch one fake Claude Code process and leave it running across a writer crash.
import assert from "node:assert/strict";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { resolveCheckout } from "../../src/project.ts";
import { enableProjectClaims } from "../../src/project-claim-policy.ts";
import { SessionCatalog } from "../../src/session-catalog.ts";
import { openProbe } from "./settlement.ts";

const [, , cwd, database] = process.argv;
const model = "claude-test-model";
const { harness, branches } = await openProbe(cwd, [], await openNodeSqliteStorage(database), model);
const location = await resolveCheckout(cwd);
const catalog = new SessionCatalog(harness);
const agent = { model: { provider: "faux", modelId: "faux-1" } };
const first = await catalog.createProjectSession(location, agent, context);
const second = await catalog.createProjectSession(location, agent, context);
await enableProjectClaims(harness, location.project, context);
const preview = await branches.previewClaude(first.id, model, context);
assert.ok(preview);
await branches.queueCommand(
	first.id,
	{ kind: "claude-code", id: "crash", text: "hold", model, approval: preview.approval },
	context,
);
process.send?.({ first: first.id, second: second.id });
