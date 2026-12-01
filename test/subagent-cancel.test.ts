// Offline cancellation boundary: preserve a late descendant outcome without waking the cancelled subagent.
import assert from "node:assert/strict";
import test from "node:test";
import { awaitWithContext, BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import {
	createRegistry,
	defineDoc,
	defineExtension,
	defineTask,
	Harness,
	MemoryStorage,
} from "@earendil-works/pi-durable";
import type { Conversation } from "@earendil-works/pi-durable";

const Cancellation = defineDoc<{ requested?: true }>({
	kind: "nest.probe.subagent-cancellation",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({}),
	checkpointWhen: () => false,
});

void test(
	"targeted cancellation waits for descendants and routes one notice only to the spawning branch",
	{ timeout: 10_000 },
	async (t) => {
		const running = {
			anchor: Promise.withResolvers<void>(),
			descendant: Promise.withResolvers<void>(),
			unrelated: Promise.withResolvers<void>(),
		};
		const aborting = Promise.withResolvers<void>();
		const finishAbort = Promise.withResolvers<void>();
		const never = Promise.withResolvers<void>();
		const work = defineTask<keyof typeof running, { phase: "hold" }, null>({
			name: "nest.probe.pending-work",
			version: 1,
			initial: () => ({ phase: "hold" }),
			phases: {
				hold: async ({ input }, _runtime, ctx) => {
					running[input].resolve();
					await awaitWithContext(never.promise, ctx);
				},
			},
			abort: async ({ input }, runtime, ctx) => {
				if (input === "descendant") {
					aborting.resolve();
					await awaitWithContext(finishAbort.promise, ctx);
				}
				await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx);
			},
		});
		const provider = fauxProvider();
		let calls = 0;
		provider.setResponses([
			(request) => {
				calls++;
				assert.equal(request.messages.at(-1)?.content, "Subagent cancelled.");
				return fauxAssistantMessage("Cancellation acknowledged by parent.");
			},
		]);
		const models = createModels();
		models.setProvider(provider.provider);
		const registry = createRegistry();
		registry.install(defineExtension({ name: "nest.probe.cancellation", tasks: [work] }));
		const harness = await Harness.open(new MemoryStorage(), { models, registry }, context);
		t.after(async () => {
			finishAbort.resolve();
			await harness.close(context);
		});
		const agent = { model: { provider: "faux", modelId: "faux-1" } };
		const parent = await harness.root(context, { agent });
		const child = await harness.createConversation({ ownership: { kind: "ownerless" }, agent }, context);
		const nested = await child.commit(async (tx) => {
			const anchor = await tx.createTask(work, "anchor", {
				ownership: { kind: "conversation" },
				background: true,
			});
			const scope = await tx.createConversation({ ownership: { kind: "task", taskId: anchor } });
			const descendant = await tx.createTask(work, "descendant", {
				ownership: { kind: "conversation" },
				conversationId: scope.id,
				background: true,
			});
			return { anchor, descendant };
		}, context);
		const unrelated = await parent.commit(
			(tx) =>
				tx.createTask(work, "unrelated", {
					ownership: { kind: "conversation" },
					background: true,
				}),
			context,
		);
		harness.resume();
		await Promise.all(Object.values(running).map((gate) => gate.promise));
		await child.abort(context);
		assert.equal((await harness.commit((tx) => tx.task(nested.descendant), context))?.abortRequested, false);

		const cancelled = cancelSubagent(parent, child);
		await aborting.promise;
		await recordOutcome(child, "A late descendant result.");
		assert.equal(calls, 0);
		assert.equal((await child.entries({}, 5, undefined, context)).items[0]?.kind, "nest.probe.late-outcome");
		assert.equal(
			await harness.commit((tx) => tx.submissionByRequest(child.id, "descendant-report"), context),
			undefined,
		);
		assert.equal(
			await harness.commit((tx) => tx.submissionByRequest(parent.id, `cancelled:${child.id}`), context),
			undefined,
		);
		finishAbort.resolve();
		const notice = await cancelled;
		assert.equal((await notice.wait(context)).status, "done");
		const retry = await cancelSubagent(parent, child);
		assert.equal(retry.id, notice.id);
		for (const id of [nested.anchor, nested.descendant]) {
			assert.equal((await harness.waitForTask(id, context)).state.outcome.status, "aborted");
		}
		assert.equal((await harness.commit((tx) => tx.task(unrelated), context))?.abortRequested, false);
		assert.equal(calls, 1);
	},
);

async function cancelSubagent(parent: Conversation, child: Conversation) {
	// Mark before crossing the background boundary so a committed late report sees the cancellation.
	await child.commit(async (tx) => {
		(await tx.doc(Cancellation, child.id)).requested = true;
	}, context);
	await child.abort(context, { background: true });
	return parent.submit(
		{
			type: "input",
			whenBusy: "followUp",
			requestId: `cancelled:${child.id}`,
			content: "Subagent cancelled.",
		},
		context,
	);
}

function recordOutcome(child: Conversation, text: string) {
	return child.commit(async (tx) => {
		const { requested } = await tx.doc(Cancellation, child.id);
		if (requested) {
			await tx.appendEntry(child.id, { kind: "nest.probe.late-outcome", data: text });
		} else {
			await child.submit(tx, {
				type: "input",
				whenBusy: "followUp",
				requestId: "descendant-report",
				content: text,
			});
		}
	}, context);
}
