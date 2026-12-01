// Start a script whose first nested call stays in flight until the parent kills us.
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { openNest } from "../../src/index.ts";

const [, , directory, url] = process.argv;
if (!directory || !url) {
	throw new Error("Expected state directory and fixture URL");
}
const provider = fauxProvider();
const models = createModels();
models.setProvider(provider.provider);
provider.setResponses([
	fauxAssistantMessage(
		[
			fauxToolCall("codemode", {
				code: `
await tools.mcp__hung__echo({ phase: "first" });
return await tools.mcp__hung__echo({ phase: "second" });
`,
			}),
		],
		{ stopReason: "toolUse" },
	),
]);
const nest = await openNest({
	directory,
	models,
	mcpServers: { hung: { url } },
	extensions: [],
	agent: { model: { provider: "faux", modelId: "faux-1" } },
});
await nest.branches.submit(
	nest.root,
	{ text: "Run fixture script", requestId: "script", mode: "followUp" },
	context,
);
setInterval(() => {}, 1000);
