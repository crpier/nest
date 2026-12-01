// Exercise the model-facing history tools without adding turns to their source.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import {
	createRegistry,
	defineExtension,
	defineTool,
	Harness,
	MemoryStorage,
} from "@earendil-works/pi-durable";
import { obj } from "@earendil-works/pi-schema";
import { ConversationHistory } from "../src/conversation-history.ts";
import { createHistoryTools } from "../src/history-tools.ts";
import { recordSessionStart, SessionCatalog } from "../src/session-catalog.ts";

void test(
	"search finds original text once, and the destination can page text without seeing source tool output",
	{ timeout: 10_000 },
	async (t) => {
		const provider = fauxProvider();
		const models = createModels();
		models.setProvider(provider.provider);
		const registry = createRegistry();
		const omit = defineTool({
			name: "probe_omit",
			description: "Return fixture output that history reads should omit",
			parameters: obj({}),
			execute: async () => ({ output: [{ type: "text", text: "OMIT-TOOL-OUTPUT" }] }),
		});
		registry.install(defineExtension({ name: "nest.history-probe", tools: [omit] }));
		registry.install(
			createHistoryTools(
				() => history,
				() => sessions,
			),
		);
		const harness = await Harness.open(new MemoryStorage(), { models, registry }, context);
		t.after(() => harness.close(context));
		const history = new ConversationHistory(harness);
		const sessions = new SessionCatalog(harness);
		const agent = { model: { provider: "faux", modelId: "faux-1" } };
		const source = await harness.root(context, { agent, init: recordSessionStart });
		await sessions.setTitle(source.id, "The Goldfinch Record", context);
		const destination = await harness.createConversation(
			{ agent, ownership: { kind: "ownerless" } },
			context,
		);
		harness.resume();
		provider.setResponses([fauxAssistantMessage("Older evidence.")]);
		await (await source.submit({ type: "input", content: "An older question" }, context)).wait(context);
		for (let i = 0; i < 6; i++) {
			provider.setResponses([fauxAssistantMessage(`Intervening answer ${i}.`)]);
			const input = await source.submit({ type: "input", content: `Intervening question ${i}` }, context);
			assert.equal((await input.wait(context)).status, "done");
		}
		provider.setResponses([
			fauxAssistantMessage([fauxToolCall(omit.name, {})], { stopReason: "toolUse" }),
			fauxAssistantMessage("The record mentions Goldfinch."),
		]);
		await (await source.submit({ type: "input", content: "A recent question" }, context)).wait(context);
		await source.waitForIdle(context);
		const original = await history.read(source.id, {}, 1, undefined, context);
		const answer = original?.items[0]?.id;
		assert.ok(answer);
		await source.fork(answer, { ownership: { kind: "ownerless" } }, context);

		provider.setResponses([
			fauxAssistantMessage([fauxToolCall("search_sessions", { query: "REC goldfinch" })], {
				stopReason: "toolUse",
			}),
			(request) => {
				const last = request.messages.at(-1);
				assert.equal(last?.role, "toolResult");
				const text = last.content[0];
				assert.equal(text?.type, "text");
				assert.deepEqual(JSON.parse(text.text), {
					hits: [{ root: source.id, title: "The Goldfinch Record" }],
					more: false,
				});
				return fauxAssistantMessage([fauxToolCall("search_history", { query: "Goldfinch" })], {
					stopReason: "toolUse",
				});
			},
			(request) => {
				const last = request.messages.at(-1);
				assert.equal(last?.role, "toolResult");
				const text = last.content[0];
				assert.equal(text?.type, "text");
				assert.deepEqual(JSON.parse(text.text), {
					hits: [
						{
							conversation: source.id,
							entry: answer,
							message: 0,
							part: 0,
							snippet: "The record mentions Goldfinch.",
						},
					],
					more: false,
				});
				return fauxAssistantMessage(
					[fauxToolCall("read_history", { conversation: source.id, through: answer })],
					{ stopReason: "toolUse" },
				);
			},
			(request) => {
				const last = request.messages.at(-1);
				assert.equal(last?.role, "toolResult");
				const text = last.content[0];
				assert.equal(text?.type, "text");
				assert.match(text.text, /Goldfinch/);
				assert.doesNotMatch(text.text, /Older evidence|OMIT-TOOL-OUTPUT|probe_omit/);
				const cursor = /"nextThrough":(\d+)/.exec(text.text);
				assert.ok(cursor);
				return fauxAssistantMessage(
					[fauxToolCall("read_history", { conversation: source.id, through: Number(cursor[1]) })],
					{ stopReason: "toolUse" },
				);
			},
			(request) => {
				const last = request.messages.at(-1);
				assert.equal(last?.role, "toolResult");
				const text = last.content[0];
				assert.equal(text?.type, "text");
				assert.match(text.text, /Older evidence/);
				assert.match(text.text, /"nextThrough":null/);
				assert.doesNotMatch(text.text, /Goldfinch|OMIT-TOOL-OUTPUT|probe_omit/);
				return fauxAssistantMessage("Found the evidence.");
			},
		]);
		const turn = await destination.submit({ type: "input", content: "Look up the bird record" }, context);
		assert.equal((await turn.wait(context)).status, "done");
		const last = (await destination.entries({}, 1, undefined, context)).items[0];
		assert.match(JSON.stringify(last?.model), /Found the evidence/);
		assert.deepEqual(await history.read(source.id, {}, 1, undefined, context), original);
	},
);
