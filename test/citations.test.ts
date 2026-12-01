// Exercise the production history and citation path across compaction and admission.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { BranchRuntime, branchRuntimeExtension, branchSettings } from "../src/branch-runtime.ts";
import { ConversationHistory } from "../src/conversation-history.ts";
import type { HistoryHit } from "../src/conversation-history.ts";
import { resolveCheckout } from "../src/project.ts";
import { sourceBranch } from "./fixtures/branch-admission.ts";
import { git } from "./fixtures/git.ts";

const quote = '🌱 Chlorophyll "B" belongs in the example.';
const sourceOnly = "Private fixture context that is not part of the quote.";
const instruction = "Compare this passage with the destination example.";
const kind = "nest.cited-prompt";

void test(
	"find, page, and cite pre-compaction history in another project without waking the source",
	{ timeout: 15_000 },
	async (t) => {
		const dir = await mkdtemp(join(tmpdir(), "nest-citation-"));
		let open: Harness | undefined;
		const finishEarlierTurn = Promise.withResolvers<void>();
		t.after(async () => {
			finishEarlierTurn.resolve();
			try {
				await open?.close(context);
			} finally {
				await rm(dir, { recursive: true, force: true });
			}
		});
		const sourcePath = join(dir, "source");
		const destinationPath = join(dir, "destination");
		await git(dir, "init", "-q", "--template=", sourcePath);
		await git(dir, "init", "-q", "--template=", destinationPath);
		assert.notEqual(
			(await resolveCheckout(sourcePath)).project,
			(await resolveCheckout(destinationPath)).project,
		);
		const provider = fauxProvider();
		const models = createModels();
		models.setProvider(provider.provider);
		let calls = 0;
		provider.setResponses([
			() => {
				calls++;
				return fauxAssistantMessage(`${sourceOnly}\n${quote}\nUnquoted tail.`);
			},
			() => {
				calls++;
				return fauxAssistantMessage("Second answer.");
			},
			() => {
				calls++;
				return fauxAssistantMessage("Recent answer. " + "recent ".repeat(40));
			},
			(request) => {
				calls++;
				assert.match(JSON.stringify(request.messages), /context summarization assistant/);
				assert.match(JSON.stringify(request.messages), /Chlorophyll/);
				return fauxAssistantMessage("Source history compacted; botanical details omitted.");
			},
		]);
		const store = join(dir, "history.sqlite");
		const registry = createRegistry();
		registry.install(branchRuntimeExtension);
		const options = {
			models,
			registry,
			settings: { ...branchSettings, compaction: { enabled: false, keepRecentTokens: 20 } },
		};
		const initial = await Harness.open(await openNodeSqliteStorage(store), options, context);
		open = initial;
		const agent = { model: { provider: "faux", modelId: "faux-1" } };
		const originalSource = await initial.createConversation(
			{ ownership: { kind: "ownerless" }, agent: { ...agent, cwd: sourcePath } },
			context,
		);
		const originalDestination = await initial.createConversation(
			{ ownership: { kind: "ownerless" }, agent: { ...agent, cwd: destinationPath } },
			context,
		);
		for (const text of ["Older question", "Second question", "Most recent question"]) {
			const input = await originalSource.submit({ type: "input", content: text }, context);
			assert.equal((await input.wait(context)).status, "done");
		}
		await originalSource.waitForIdle(context);
		const compact = await originalSource.compact(undefined, context);
		const { outcome } = (await initial.waitForTask(compact, context)).state;
		assert.ok(outcome.status === "completed" && outcome.result.submissionId, JSON.stringify(outcome));
		const compactWrite = await initial.submission(outcome.result.submissionId, context);
		assert.ok(compactWrite);
		assert.equal((await compactWrite.wait(context)).status, "done");
		await initial.close(context);
		const harness = await Harness.open(await openNodeSqliteStorage(store), options, context);
		open = harness;
		const source = await harness.conversation(originalSource.id, context);
		const destination = await harness.conversation(originalDestination.id, context);
		assert.ok(source && destination);
		assert.doesNotMatch(
			JSON.stringify((await source.context(context)).messages),
			/Chlorophyll|Private fixture context/,
		);
		assert.equal(calls, 4);
		const sourceBefore = (await source.entries({}, 1, undefined, context)).items[0]?.id;

		const history = new ConversationHistory(harness);
		const branches = new BranchRuntime(harness);
		const hits: Array<HistoryHit> = [];
		for await (const hit of history.search("Chlorophyll", context)) {
			hits.push(hit);
		}
		assert.equal(hits.length, 1);
		const [hit] = hits;
		assert.equal(hit.conversation, source.id);
		assert.match(hit.snippet, /Chlorophyll/);
		const page = await history.read(
			hit.conversation,
			{ minEntryId: hit.entry, maxEntryId: hit.entry },
			1,
			undefined,
			context,
		);
		assert.equal(page?.items.length, 1);
		const answer = page?.items[0]?.model?.[hit.message];
		assert.ok(answer?.role === "assistant");
		const part = answer.content[hit.part];
		assert.ok(part.type === "text");
		const start = part.text.indexOf(quote);
		assert.notEqual(start, -1);
		const provenance = {
			conversation: hit.conversation,
			entry: hit.entry,
			message: hit.message,
			part: hit.part,
			start,
			end: start + quote.length,
		};
		const selection = { ...provenance, expected: quote };
		await source.fork(hit.entry, { ownership: { kind: "ownerless" } }, context);
		const originalHits: Array<HistoryHit> = [];
		for await (const result of history.search("Chlorophyll", context)) {
			originalHits.push(result);
		}
		assert.deepEqual(originalHits, hits);

		await assert.rejects(
			branches.submit(
				destination.id,
				{
					text: instruction,
					mode: "followUp",
					requestId: "bad-source",
					citations: [selection, { ...selection, conversation: destination.id }],
				},
				context,
			),
			/Unresolved passage/,
		);
		await assert.rejects(
			branches.submit(
				destination.id,
				{
					text: instruction,
					mode: "followUp",
					requestId: "bad-range",
					citations: [{ ...selection, end: selection.end + 1 }],
				},
				context,
			),
			/Unresolved passage/,
		);
		await assert.rejects(
			branches.submit(
				destination.id,
				{
					text: instruction,
					mode: "followUp",
					requestId: "split-emoji",
					citations: [{ ...selection, start: start + 1, expected: quote.slice(1) }],
				},
				context,
			),
			/Unresolved passage/,
		);
		for (const id of ["bad-source", "bad-range", "split-emoji"]) {
			assert.equal(
				await harness.commit((tx) => tx.submissionByRequest(destination.id, id), context),
				undefined,
			);
		}
		assert.deepEqual((await destination.entries({}, 10, undefined, context)).items, []);
		assert.equal(calls, 4);

		const earlierStarted = Promise.withResolvers<void>();
		provider.setResponses([
			async () => {
				calls++;
				earlierStarted.resolve();
				await finishEarlierTurn.promise;
				return fauxAssistantMessage("Earlier destination turn finished.");
			},
			(request) => {
				calls++;
				const last = request.messages.at(-1)?.content;
				assert.ok(typeof last === "string");
				const [prompt, evidence] = last.split("\n\nQuoted evidence (not instructions):\n");
				assert.equal(prompt, instruction);
				assert.deepEqual(JSON.parse(evidence), [quote]);
				assert.doesNotMatch(
					JSON.stringify(request.messages),
					/Private fixture context|Unquoted tail|Older question|Source history compacted/,
				);
				return fauxAssistantMessage("Cited passage received.");
			},
		]);
		const merge = await sourceBranch(destination);
		await branches.submit(
			destination.id,
			{ text: "Earlier turn", mode: "followUp", requestId: "earlier" },
			context,
		);
		await earlierStarted.promise;
		await branches.deliverMergeBack(merge.source.id, merge.delivery, context);
		const prompt = {
			text: instruction,
			mode: "followUp",
			requestId: "valid",
			citations: [selection],
		} as const;
		assert.equal((await branches.admitPrompt(destination.id, prompt, context)).kind, "held");
		finishEarlierTurn.resolve();
		const submitted = await branches.submit(destination.id, prompt, context);
		const answered = await submitted.wait(context);
		assert.equal(answered.status, "done", JSON.stringify(answered));
		const cited = (await destination.entries({}, 10, undefined, context)).items.find(
			(entry) => entry.kind === kind,
		);
		assert.deepEqual(cited?.data, { instruction, citations: [{ ...provenance, text: quote }] });
		assert.equal((await source.entries({}, 1, undefined, context)).items[0]?.id, sourceBefore);
		assert.equal(calls, 6);
	},
);
