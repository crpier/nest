import { setTimeout as delay } from "node:timers/promises";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { startDaemon } from "../../src/daemon.ts";

const brief = `I checked the cache path and ran the fixture. **The replay preserves the same request prefix**, and the local runner recorded one result without executing any tools from the replay.

### What I verified

- The latest real request owns the cache target.
- Tool outputs stay in the conversation that produced them.
- A replay doesn’t add an assistant turn.

Here’s the fixture command for reference:

\`\`\`sh
node --test test/cache-warming-replay.test.ts
\`\`\`

The OAuth route is still excluded: we don’t have a supported output cap there.

<a href="https://example.com/nest-vim-fixture" data-vim-composer aria-keyshortcuts="Shift+F10">Fixture link</a>`;

export function startBranchNamingDemo(directory: string, release: Promise<void>) {
	const faux = fauxProvider({ tokensPerSecond: 500 });
	faux.setResponses([
		fauxAssistantMessage("The fork compares write-ahead logging."),
		async () => {
			await release;
			return fauxAssistantMessage("Compare SQLite WAL");
		},
	]);
	const models = createModels();
	models.setProvider(faux.provider);
	return startDaemon({
		directory,
		models,
		extensions: [],
		automaticBranchTitles: true,
		agent: { model: { provider: "faux", modelId: "faux-1" }, cwd: directory },
	});
}

export async function startBackgroundDemo(directory: string) {
	const faux = fauxProvider({ tokensPerSecond: 500 });
	faux.setResponses([
		fauxAssistantMessage([fauxToolCall("bash", { command: "exec sleep 45" })], { stopReason: "toolUse" }),
		fauxAssistantMessage("That Bash job is now running in the background."),
		fauxAssistantMessage("The job result was delivered here."),
		async (_request, options) => {
			await delay(45_000, undefined, { signal: options?.signal });
			return fauxAssistantMessage("Delegate finished.");
		},
		fauxAssistantMessage("The delegate result was delivered here."),
	]);
	const models = createModels();
	models.setProvider(faux.provider);
	return startDaemon({
		directory,
		models,
		extensions: [],
		bashHandoffMs: 50,
		agent: { model: { provider: "faux", modelId: "faux-1" }, cwd: directory },
	});
}

export function startDemo(
	directory: string,
	gates?: { followUp: Promise<void>; title: Promise<void> },
	claudeCodeModel?: string,
) {
	const faux = fauxProvider({
		tokensPerSecond: 120,
		tokenSize: { min: 5, max: 8 },
		models: [
			{ id: "faux-1", name: "Fixture One" },
			{ id: "faux-2", name: "Fixture Two" },
		],
	});
	faux.setResponses([
		fauxAssistantMessage([fauxToolCall("bash", { command: String.raw`printf '%s\n' 'Fixture passed'` })], {
			stopReason: "toolUse",
		}),
		fauxAssistantMessage(brief),
		async (_request, options) => {
			if (gates) {
				await gates.followUp;
			} else {
				await delay(900, undefined, { signal: options?.signal });
			}
			return fauxAssistantMessage(
				'The follow-up is recorded. <img src="https://invalid.example/pixel" alt="canary">',
			);
		},
		async () => {
			if (gates) {
				await gates.title;
			}
			return fauxAssistantMessage(gates ? "Fixture session title" : "This is a local scripted response.");
		},
		...Array.from({ length: 11 }, () => fauxAssistantMessage("This is a local scripted response.")),
	]);
	const models = createModels();
	models.setProvider(faux.provider);
	return startDaemon({
		directory,
		models,
		extensions: [],
		claudeCodeModel,
		agent: { model: { provider: "faux", modelId: "faux-1" }, cwd: directory },
	});
}
