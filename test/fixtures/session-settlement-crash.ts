// Leave a production cutoff with an OS process still running when the test kills the writer.
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { resolveCheckout } from "../../src/project.ts";
import { enableProjectClaims } from "../../src/project-claim-policy.ts";
import { SessionCatalog } from "../../src/session-catalog.ts";
import { SessionSettlement } from "../../src/session-settlement.ts";
import { bashCall, openProbe } from "./settlement.ts";

const [, , cwd, database] = process.argv;
const { harness, branches } = await openProbe(
	cwd,
	[bashCall, fauxAssistantMessage("Job handed off.")],
	await openNodeSqliteStorage(database),
);
const location = await resolveCheckout(cwd);
const catalog = new SessionCatalog(harness);
const agent = { model: { provider: "faux", modelId: "faux-1" } };
const first = await catalog.createProjectSession(location, agent, context);
await catalog.createProjectSession(location, agent, context);
await enableProjectClaims(harness, location.project, context);
await (
	await branches.submit(first.id, { text: "Start", requestId: "start", mode: "followUp" }, context)
).wait(context);
await new SessionSettlement(harness).request(first.id, "crash", context);
await branches.admitPrompt(first.id, { text: "Later", requestId: "later", mode: "followUp" }, context);
process.send?.("cutoff-stored");
