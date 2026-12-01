// Exercise the built-in skill and authorization through actual faux model turns.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import { openBackend } from "../src/backend.ts";

void test(
	"Nest Inspect loads on explicit invocation and gives SQL only the selected, pinned transcript",
	{ timeout: 12_000 },
	async (t) => {
		const directory = await mkdtemp(join(tmpdir(), "nest-inspect-"));
		const faux = fauxProvider();
		const models = createModels();
		models.setProvider(faux.provider);
		const backend = await openBackend(directory, {
			directory,
			models,
			agent: { model: { provider: "faux", modelId: "faux-1" }, cwd: directory },
			extensions: [],
		});
		t.after(async () => {
			await backend.close();
			await rm(directory, { recursive: true, force: true });
		});
		const source = await backend.harness.createConversation(
			{ ownership: { kind: "ownerless" }, agent: { model: { provider: "faux", modelId: "faux-1" } } },
			context,
		);
		const other = await backend.harness.createConversation({ ownership: { kind: "ownerless" } }, context);
		await source.commit(async (tx) => {
			await tx.appendEntry(source.id, { kind: "fixture.evidence", data: { detail: "SOURCE_ONLY" } });
			await tx.appendEntry(other.id, { kind: "fixture.evidence", data: { detail: "NOT_AUTHORIZED" } });
		}, context);
		let request = 0;
		async function submit(text: string, ...responses: Array<FauxResponseStep>) {
			faux.setResponses(responses);
			const receipt = await backend.api.branches.submit(
				backend.root.id,
				{ text, mode: "followUp", requestId: `inspect-${++request}` },
				context,
			);
			const outcome = await receipt.wait(context);
			assert.equal(outcome.status, "done", JSON.stringify(outcome));
			await backend.root.waitForIdle(context);
			assert.equal(faux.getPendingResponseCount(), 0);
		}
		const question =
			"SELECT e.id, j.value AS detail FROM entries e, json_each(e.record, '$.data') j WHERE e.kind = 'fixture.evidence' AND j.key = 'detail'";
		await submit(
			"Try SQL without a Nest Inspect invocation.",
			(request) => {
				assert.doesNotMatch(JSON.stringify(request.messages), /# Nest Inspect/);
				return call(question);
			},
			({ messages }) => {
				assert.match(result(messages), /SQL requires a fresh user \/nest-inspect request/);
				return fauxAssistantMessage("Access requires Nest Inspect.");
			},
		);
		await submit(
			`/nest-inspect --chat=${source.id} Find the evidence.`,
			async ({ messages }) => {
				assert.match(JSON.stringify(messages), /# Nest Inspect/);
				assert.match(JSON.stringify(messages), /SQLite migrations/);
				await source.commit(
					(tx) => tx.appendEntry(source.id, { kind: "fixture.evidence", data: { detail: "ARRIVED_LATER" } }),
					context,
				);
				return call(question);
			},
			({ messages }) => {
				const text = result(messages);
				assert.match(text, /SOURCE_ONLY/);
				assert.doesNotMatch(text, /NOT_AUTHORIZED|ARRIVED_LATER/);
				return call(`ATTACH DATABASE '${join(directory, "forbidden.sqlite")}' AS forbidden`);
			},
			({ messages }) => {
				assert.match(result(messages), /not authorized/);
				return call("DELETE FROM entries RETURNING id");
			},
			({ messages }) => {
				assert.match(result(messages), /not authorized/);
				return call("SELECT 1; SELECT 2");
			},
			({ messages }) => {
				assert.match(result(messages), /Expected a single SQL statement/);
				return fauxAssistantMessage("Evidence found.");
			},
		);
		await submit(
			"/nest-inspect Count the current conversation's inputs.",
			call("SELECT COUNT(*) AS inputs FROM entries WHERE kind IN ('pi.user', 'nest.inspect-input')"),
			({ messages }) => {
				assert.match(result(messages), /"rows":\[\{"inputs":2\}\]/);
				return fauxAssistantMessage("Two prior inputs.");
			},
		);
		await submit("Does the preceding Nest Inspect grant carry over?", call(question), ({ messages }) => {
			assert.doesNotMatch(JSON.stringify(messages), /# Nest Inspect/);
			assert.match(result(messages), /SQL requires a fresh user \/nest-inspect request/);
			return fauxAssistantMessage("No.");
		});
	},
);

function call(sql: string) {
	return fauxAssistantMessage([fauxToolCall("nest_inspect_query", { sql })], { stopReason: "toolUse" });
}

function result(messages: ReadonlyArray<Message>): string {
	const message = messages.findLast(({ role }) => role === "toolResult");
	assert.equal(message?.role, "toolResult");
	const block = message.content[0];
	assert.equal(block?.type, "text");
	return block.text;
}
