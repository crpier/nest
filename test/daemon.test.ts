// Verify admission, reconnect, and hard-crash recovery through the socket, not Harness internals.
import assert from "node:assert/strict";
import { execFile, fork } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import type { TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import {
	fauxAssistantMessage,
	fauxProvider,
	fauxThinking,
	fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { startDaemon } from "../src/daemon.ts";
import { resolveCheckout } from "../src/project.ts";
import { openAdmission, sourceBranch } from "./fixtures/branch-admission.ts";
import { git as fixtureGit } from "./fixtures/git.ts";

const input = { text: "Record one effect.", requestId: "record-once" };

void test(
	"a new client recovers a discarded receipt and the displayable result by request ID",
	{ timeout: 10_000 },
	async (t) => {
		const state = await createState(t);
		const worker = await startWorker(state, "detach");
		const started = worker.waitFor("tool-started");
		assert.equal((await exchange(state, "GET", promptLookup(input.requestId))).status, 404);
		const submittingClient = request({
			socketPath: state.socket,
			method: "POST",
			path: "/input",
			signal: state.signal,
		});
		// Send the request but close without reading or storing its response body.
		submittingClient.once("response", (response) => response.destroy());
		const disconnected = once(submittingClient, "close");
		submittingClient.end(JSON.stringify(input));
		await Promise.all([disconnected, started]);
		const running = await exchange(state, "GET", promptLookup(input.requestId));
		assert.equal(running.status, 200);
		const { id, entry } = objectBody(running.body);
		assert.ok(typeof id === "number" && typeof entry === "number");
		assert.deepEqual(running.body, { id, submissionId: id, entry, turn: entry, state: "running" });
		await assert.rejects(readFile(join(state.directory, "effects.log")), { code: "ENOENT" });
		worker.release();
		await assertAnswered(state, id);
		const answered = objectBody((await exchange(state, "GET", promptLookup(input.requestId))).body);
		assert.equal(typeof answered.answer, "number");
		assert.deepEqual(answered, { id, submissionId: id, entry, answer: answered.answer, state: "answered" });
		const view = await waitForView(state, /"phase":"idle".*"turns":\[\{/);
		assert.deepEqual(view.turns, [{ conversationId: 1, first: entry, last: answered.answer }]);
		assert.equal(objectBody(view.progress).phase, "idle");
		assert.equal(userMessages(view).filter((text) => text === input.text).length, 1);
		const display = JSON.stringify(view);
		assert.match(display, /"type":"toolCall","id":.*"name":"record"/);
		assert.match(display, /"role":"toolResult"/);
		assert.doesNotMatch(display, /"docs"|"arguments"|"usage"|"diagnostics"|"toolsAdded"/);
		assert.equal(await submit(state), id);
		await assertResult(state);
	},
);

void test(
	"a failed prompt exposes its state without its provider error detail",
	{ timeout: 10_000 },
	async (t) => {
		const state = await createState(t);
		const faux = fauxProvider();
		faux.setResponses([
			fauxAssistantMessage([], { stopReason: "error", errorMessage: "PRIVATE_PROVIDER_DETAIL" }),
		]);
		const models = createModels();
		models.setProvider(faux.provider);
		const daemon = await startDaemon({
			directory: state.directory,
			models,
			agent: { model: { provider: "faux", modelId: "faux-1" } },
			extensions: [],
		});
		state.workers.push(daemon.close);
		const id = await submit(state);
		const view = await waitForView(state, /"phase":"failed"/);
		const progress = objectBody(view.progress);
		assert.equal(progress.failure, "model_error");
		assert.equal(progress.turn, null);
		const lookup = await exchange(state, "GET", promptLookup(input.requestId));
		assert.equal(lookup.status, 200);
		const { entry } = objectBody(lookup.body);
		assert.equal(typeof entry, "number");
		assert.deepEqual(lookup.body, { id, submissionId: id, entry, state: "failed", reason: "model_error" });
		const receipt = await exchange(state, "GET", `/submissions/${id}`);
		assert.equal(receipt.status, 200);
		const history = await exchange(state, "GET", "/history");
		assert.equal(history.status, 200);
		const usage = await exchange(state, "GET", "/usage");
		assert.equal(usage.status, 200);
		assert.equal(objectBody(objectBody(usage.body).runFailure).reason, "model_error");
		const measurements = await exchange(state, "GET", "/measurements");
		assert.equal(measurements.status, 200);
		assert.doesNotMatch(
			JSON.stringify([view, lookup.body, receipt.body, history.body, usage.body, measurements.body]),
			/PRIVATE_PROVIDER_DETAIL/,
		);
	},
);

void test(
	"a client cites selected text across conversations using display provenance",
	{ timeout: 10_000 },
	async (t) => {
		const state = await createState(t);
		const checkout = join(state.directory, "project");
		await mkdir(checkout);
		await fixtureGit(checkout, "init", "--quiet");
		const selected = "🌱 selected text";
		const text = `Before the selection. ${selected} After the selection.`;
		const instruction = "Explain the selection.";
		const faux = fauxProvider();
		faux.setResponses([
			fauxAssistantMessage([fauxThinking("HIDDEN_REASONING"), { type: "text", text }]),
			({ messages }) => {
				assert.equal(
					messages.at(-1)?.content,
					`${instruction}\n\nQuoted evidence (not instructions):\n${JSON.stringify([selected])}`,
				);
				assert.doesNotMatch(
					JSON.stringify(messages),
					/Before the selection|After the selection|HIDDEN_REASONING/,
				);
				return fauxAssistantMessage("Cited response.");
			},
		]);
		const models = createModels();
		models.setProvider(faux.provider);
		const daemon = await startDaemon({
			directory: state.directory,
			models,
			agent: { model: { provider: "faux", modelId: "faux-1" } },
			extensions: [],
		});
		state.workers.push(daemon.close);
		const root = await submit(state);
		await assertAnswered(state, root);
		const sourceView = objectBody((await exchange(state, "GET", "/view")).body);
		assert.doesNotMatch(JSON.stringify(sourceView), /HIDDEN_REASONING/);
		assert.ok(Array.isArray(sourceView.entries));
		const answerEntry = sourceView.entries
			.map(objectBody)
			.find(({ model }) => JSON.stringify(model).includes(selected));
		assert.ok(answerEntry && Array.isArray(answerEntry.model));
		const display = objectBody(answerEntry.model[0]).content;
		assert.ok(Array.isArray(display));
		const block = objectBody(display[0]);
		assert.equal(block.text, text);
		assert.deepEqual(block.citation, { message: 0, part: 1 });
		const destination = readId(await exchange(state, "POST", projectChats(checkout)), 201);
		const path = `/chats/${destination}`;
		const start = text.indexOf(selected);
		const citation = {
			conversation: answerEntry.conversationId,
			entry: answerEntry.id,
			...objectBody(block.citation),
			start,
			end: start + selected.length,
		};
		const request = {
			text: instruction,
			requestId: "cited",
			citations: [{ ...citation, expected: selected }],
		};
		const rejected = await exchange(
			state,
			"POST",
			`${path}/input`,
			JSON.stringify({
				...request,
				citations: [request.citations[0], { ...citation, start: start + 1, expected: selected.slice(1) }],
			}),
		);
		assert.equal(rejected.status, 422);
		assert.equal(objectBody(rejected.body).code, "unresolved_citation");
		assert.equal((await exchange(state, "GET", `${path}${promptLookup("cited")}`)).status, 404);
		for (const inspection of [
			{ requestId: "bad-inspection", text: "/nest-inspect --chat=01 What ran?" },
			{ requestId: "unknown-inspection", text: "/nest-inspect --chat=999999 What ran?" },
			{ ...request, requestId: "mixed-inspection", text: "/nest-inspect What ran?" },
		]) {
			const invalid = await exchange(state, "POST", `${path}/input`, JSON.stringify(inspection));
			assert.equal(invalid.status, 422);
			assert.equal(objectBody(invalid.body).code, "invalid_inspection_request");
			assert.equal(
				(await exchange(state, "GET", `${path}${promptLookup(inspection.requestId)}`)).status,
				404,
			);
		}
		assert.equal(faux.state.callCount, 1);
		const receipt = await exchange(state, "POST", `${path}/input`, JSON.stringify(request));
		await assertAnswered(state, readId(receipt, 202));
		assert.deepEqual(await exchange(state, "POST", `${path}/input`, JSON.stringify(request)), receipt);
		const destinationView = objectBody((await exchange(state, "GET", `${path}/view`)).body);
		assert.ok(Array.isArray(destinationView.entries));
		const posted = destinationView.entries.map(objectBody).find(({ kind }) => kind === "nest.cited-prompt");
		assert.deepEqual(posted?.model, [{ role: "user", content: instruction }]);
		assert.deepEqual(posted?.citations, [{ ...citation, text: selected }]);
		assert.doesNotMatch(
			JSON.stringify(destinationView),
			/Before the selection|After the selection|HIDDEN_REASONING/,
		);
		assert.equal(faux.state.callCount, 2);
	},
);

void test(
	"a queued merge-back can be cancelled or retried without waking its parent",
	{ timeout: 10_000 },
	async (t) => {
		const state = await createState(t);
		const childStarted = Promise.withResolvers<void>();
		const releaseChild = Promise.withResolvers<void>();
		const faux = fauxProvider();
		faux.setResponses([
			fauxAssistantMessage("Root answer before fork."),
			async () => {
				childStarted.resolve();
				await releaseChild.promise;
				return fauxAssistantMessage("Child-only finding.");
			},
			({ messages }) => {
				assert.match(JSON.stringify(messages), /Child-only finding/);
				assert.doesNotMatch(JSON.stringify(messages), /Root answer before fork/);
				return fauxAssistantMessage("Summary for the parent.");
			},
		]);
		const models = createModels();
		models.setProvider(faux.provider);
		const daemon = await startDaemon({
			directory: state.directory,
			models,
			agent: { model: { provider: "faux", modelId: "faux-1" } },
			extensions: [],
		});
		state.workers.push(async () => {
			releaseChild.resolve();
			await daemon.close();
		});
		const root = await submit(state);
		await assertAnswered(state, root);
		await waitForView(state, /"phase":"idle".*"turns":\[\{/);
		const noParent = await exchange(state, "POST", "/merge-back?requestId=root");
		assert.equal(noParent.status, 422);
		assert.equal(objectBody(noParent.body).code, "merge_back_requires_parent");
		const fork = await exchange(state, "POST", "/fork?requestId=child&point=tip");
		assert.equal(fork.status, 200);
		const { branch, at } = objectBody(fork.body);
		assert.ok(typeof branch === "number" && typeof at === "number");
		const child = `/chats/${branch}`;
		const receipt = await submit(state, child);
		await childStarted.promise;
		const cancelled = { status: 200, body: { status: "cancelled", reason: "requested" } };
		assert.equal((await exchange(state, "POST", `${child}/merge-back?requestId=cancelled`)).status, 202);
		assert.deepEqual(
			await exchange(state, "POST", `${child}/cancel-merge-back?requestId=cancelled`),
			cancelled,
		);
		assert.deepEqual(await exchange(state, "POST", `${child}/merge-back?requestId=cancelled`), cancelled);
		const merge = `${child}/merge-back?requestId=deliver`;
		assert.deepEqual(await exchange(state, "POST", merge), { status: 202, body: { status: "queued" } });
		assert.deepEqual(await exchange(state, "GET", merge), { status: 200, body: { status: "queued" } });
		releaseChild.resolve();
		await assertAnswered(state, receipt);
		const rootView = await waitForView(state, /Summary for the parent/);
		assert.equal(objectBody(rootView.progress).phase, "idle");
		assert.ok(Array.isArray(rootView.entries));
		const deliveries = rootView.entries.map(objectBody).filter(({ kind }) => kind === "nest.merge-back");
		assert.equal(deliveries.length, 1);
		const { id, mergeBack } = deliveries[0];
		const { through } = objectBody(mergeBack);
		assert.ok(typeof through === "number" && through > at);
		assert.deepEqual(mergeBack, { source: branch, from: at, through });
		const delivered = { status: 200, body: { status: "delivered", entry: id } };
		assert.deepEqual(await exchange(state, "POST", merge), delivered);
		assert.deepEqual(await exchange(state, "GET", merge), delivered);
		assert.equal(faux.state.callCount, 3);
	},
);

void test(
	"a queued fork uses the exact selected model and rejects conflicting retries",
	{ timeout: 10_000 },
	async (t) => {
		const state = await createState(t);
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const faux = fauxProvider({ models: [{ id: "primary" }, { id: "alternate" }] });
		faux.setResponses([
			async (_request, _options, _state, model) => {
				assert.equal(model.id, "primary");
				started.resolve();
				await release.promise;
				return fauxAssistantMessage("Primary done.");
			},
			(_request, _options, _state, model) => {
				assert.equal(model.id, "alternate");
				return fauxAssistantMessage("Alternate done.");
			},
		]);
		const models = createModels();
		models.setProvider(faux.provider);
		const options = {
			directory: state.directory,
			models,
			agent: { model: { provider: "faux", modelId: "primary" } },
			extensions: [],
		};
		const daemon = await startDaemon(options);
		state.workers.push(async () => {
			release.resolve();
			await daemon.close();
		});
		const catalog = await exchange(state, "GET", "/models");
		assert.equal(catalog.status, 200);
		const choices = objectBody(catalog.body).models;
		assert.ok(Array.isArray(choices));
		assert.deepEqual(
			choices.map((choice) => objectBody(choice).modelId),
			["primary", "alternate"],
		);
		assert.doesNotMatch(JSON.stringify(choices), /auth|headers|baseUrl/);
		assert.deepEqual((await exchange(state, "GET", "/model")).body, { model: options.agent.model });
		const active = await submit(state);
		await started.promise;
		const requested = "/fork?requestId=choose&point=tip&provider=faux&modelId=alternate";
		for (const malformed of [requested.replace("&modelId=alternate", ""), `${requested}&provider=faux`]) {
			assert.equal((await exchange(state, "POST", malformed)).status, 400);
		}
		const unknown = await exchange(
			state,
			"POST",
			"/fork?requestId=choose&point=tip&provider=faux&modelId=ALT",
		);
		assert.equal(unknown.status, 422);
		assert.equal(objectBody(unknown.body).code, "fork_model_unavailable");
		assert.equal((await exchange(state, "GET", "/fork?requestId=choose")).status, 404);
		assert.deepEqual(await exchange(state, "POST", requested), {
			status: 202,
			body: { status: "queued", model: { provider: "faux", modelId: "alternate" } },
		});
		for (const other of [requested.replace("alternate", "primary"), requested.replace("tip", "start")]) {
			const conflict = await exchange(state, "POST", other);
			assert.equal(conflict.status, 409);
			assert.equal(objectBody(conflict.body).code, "fork_selection_conflict");
		}
		release.resolve();
		await assertAnswered(state, active);
		await waitForView(state, /"phase":"idle".*"turns":\[\{/);
		const fork = await exchange(state, "GET", "/fork?requestId=choose");
		assert.equal(fork.status, 200);
		const { branch, status } = objectBody(fork.body);
		assert.equal(status, "forked");
		assert.equal(typeof branch, "number");
		const child = `/chats/${branch}`;
		assert.deepEqual((await exchange(state, "GET", `${child}/model`)).body, {
			model: { provider: "faux", modelId: "alternate" },
		});
		await assertAnswered(state, await submit(state, child));
		await daemon.close();
		models.setProvider(fauxProvider({ models: [{ id: "primary" }] }).provider);
		const reopened = await startDaemon(options);
		state.workers.push(reopened.close);
		assert.deepEqual(await exchange(state, "POST", requested), fork);
		assert.equal((await exchange(state, "POST", requested.replace("choose", "new"))).status, 422);
		assert.deepEqual((await exchange(state, "GET", "/model")).body, { model: options.agent.model });
	},
);

void test(
	"a delegate cancellation can be observed without stopping a sibling",
	{ timeout: 10_000 },
	async (t) => {
		const state = await createState(t);
		const targetStarted = Promise.withResolvers<void>();
		const releaseTarget = Promise.withResolvers<void>();
		const siblingStarted = Promise.withResolvers<void>();
		const releaseSibling = Promise.withResolvers<void>();
		const faux = fauxProvider();
		faux.setResponses([
			async () => {
				targetStarted.resolve();
				await releaseTarget.promise;
				return fauxAssistantMessage("Cancelled delegate answer.");
			},
			async () => {
				siblingStarted.resolve();
				await releaseSibling.promise;
				return fauxAssistantMessage("Sibling completed its work.");
			},
			({ messages }) => {
				assert.match(String(messages.at(-1)?.content), /^\[Subagent \d+\] Subagent cancelled\.$/);
				return fauxAssistantMessage("Parent received cancellation.");
			},
			({ messages }) => {
				assert.match(String(messages.at(-1)?.content), /Sibling completed its work/);
				return fauxAssistantMessage("Parent received sibling result.");
			},
		]);
		const models = createModels();
		models.setProvider(faux.provider);
		const options = {
			directory: state.directory,
			models,
			agent: { model: { provider: "faux", modelId: "faux-1" } },
			extensions: [],
		};
		const daemon = await startDaemon(options);
		state.workers.push(async () => {
			releaseTarget.resolve();
			releaseSibling.resolve();
			await daemon.close();
		});
		assert.equal((await exchange(state, "POST", "/delegate-cancellation")).status, 404);
		const target = await daemon.delegation.spawn(
			daemon.root,
			{ id: "target", brief: "Cancelled work" },
			context,
		);
		await targetStarted.promise;
		const brief = `nest.delegate-brief:${target.id}`;
		assert.equal(
			(await exchange(state, "POST", `/chats/${target.id}/withdraw-prompt?requestId=${brief}`)).status,
			404,
		);
		assert.equal(
			(
				await exchange(
					state,
					"POST",
					`/chats/${target.id}/input`,
					JSON.stringify({ ...input, requestId: brief }),
				)
			).status,
			400,
		);
		const sibling = await daemon.delegation.spawn(
			daemon.root,
			{ id: "sibling", brief: "Sibling work" },
			context,
		);
		await siblingStarted.promise;
		const base = `/chats/${target.id}`;
		const path = `${base}/delegate-cancellation`;
		assert.deepEqual(await exchange(state, "GET", path), { status: 200, body: { status: "not-requested" } });
		const accepted = await exchange(state, "POST", path);
		assert.ok(accepted.status === 202 || accepted.status === 200);
		assert.ok(["draining", "cancelled"].includes(String(objectBody(accepted.body).status)));
		const refused = await exchange(state, "POST", `${base}/input`, JSON.stringify(input));
		assert.equal(refused.status, 409);
		assert.equal(objectBody(refused.body).code, "delegate_cancelled");
		releaseTarget.resolve();
		const parent = await waitForView(state, /Parent received cancellation/);
		const terminal = { status: 200, body: { status: "cancelled" } };
		assert.deepEqual(await exchange(state, "GET", path), terminal);
		assert.deepEqual(await exchange(state, "POST", path), terminal);
		const siblingView = objectBody((await exchange(state, "GET", `/chats/${sibling.id}/view`)).body);
		assert.equal(objectBody(siblingView.progress).phase, "running");
		assert.equal(
			userMessages(parent).filter((text) => text === `[Subagent ${target.id}] Subagent cancelled.`).length,
			1,
		);
		releaseSibling.resolve();
		await waitForView(state, /Parent received sibling result/);
		await daemon.close();
		const reopened = await startDaemon(options);
		state.workers.push(reopened.close);
		assert.deepEqual(await exchange(state, "GET", path), terminal);
		assert.deepEqual(await exchange(state, "POST", path), terminal);
		assert.deepEqual(await exchange(state, "GET", `/chats/${sibling.id}/delegate-cancellation`), {
			status: 200,
			body: { status: "not-requested" },
		});
		assert.equal(faux.state.callCount, 4);
	},
);

void test(
	"manual compaction has a durable receipt and cancels only before handoff",
	{ timeout: 10_000 },
	async (t) => {
		const state = await createState(t);
		const turnStarted = Promise.withResolvers<void>();
		const releaseTurn = Promise.withResolvers<void>();
		const summaryStarted = Promise.withResolvers<void>();
		const releaseSummary = Promise.withResolvers<void>();
		const faux = fauxProvider();
		faux.setResponses([
			fauxAssistantMessage("Old answer. ".repeat(64)),
			async () => {
				turnStarted.resolve();
				await releaseTurn.promise;
				return fauxAssistantMessage("Latest answer. ".repeat(64));
			},
			async ({ messages }) => {
				assert.match(JSON.stringify(messages), /context summarization assistant/);
				summaryStarted.resolve();
				await releaseSummary.promise;
				return fauxAssistantMessage("Saved manual summary.");
			},
		]);
		const models = createModels();
		models.setProvider(faux.provider);
		const daemon = await startDaemon({
			directory: state.directory,
			models,
			agent: {
				model: { provider: "faux", modelId: "faux-1" },
				compaction: { enabled: false, keepRecentTokens: 20 },
			},
			extensions: [],
		});
		state.workers.push(async () => {
			releaseTurn.resolve();
			releaseSummary.resolve();
			await daemon.close();
		});
		assert.equal((await exchange(state, "POST", "/compaction")).status, 400);
		assert.equal((await exchange(state, "GET", "/compaction?requestId=fresh")).status, 404);
		assert.equal((await exchange(state, "POST", "/cancel-compaction?requestId=fresh")).status, 404);
		assert.equal((await exchange(state, "POST", "/compaction?requestId=fresh")).status, 202);
		let empty = await exchange(state, "GET", "/compaction?requestId=fresh");
		while (objectBody(empty.body).status === "queued") {
			empty = await exchange(state, "GET", "/compaction?requestId=fresh");
		}
		assert.deepEqual(empty, { status: 200, body: { status: "no-completed-turn" } });
		assert.equal(faux.state.callCount, 0);
		await assertAnswered(state, await submit(state));
		const active = readId(
			await exchange(
				state,
				"POST",
				"/input",
				JSON.stringify({ text: "Latest question", requestId: "latest" }),
			),
			202,
		);
		await turnStarted.promise;
		const first = "/compaction?requestId=first";
		const second = "/compaction?requestId=second";
		const queued = { status: 202, body: { status: "queued" } };
		assert.deepEqual(await exchange(state, "POST", first), queued);
		assert.deepEqual(await exchange(state, "POST", second), {
			status: 409,
			body: { code: "compaction_pending", requestId: "first" },
		});
		const cancelled = { status: 200, body: { status: "cancelled" } };
		assert.deepEqual(await exchange(state, "POST", "/cancel-compaction?requestId=first"), cancelled);
		assert.deepEqual(await exchange(state, "GET", first), cancelled);
		assert.deepEqual(await exchange(state, "POST", second), queued);
		assert.deepEqual(await exchange(state, "POST", "/cancel-compaction?requestId=first"), cancelled);
		assert.equal(faux.state.callCount, 2);
		releaseTurn.resolve();
		await assertAnswered(state, active);
		await summaryStarted.promise;
		assert.deepEqual(await exchange(state, "GET", second), { status: 200, body: { status: "running" } });
		assert.deepEqual(await exchange(state, "POST", "/cancel-compaction?requestId=second"), {
			status: 409,
			body: { code: "compaction_already_started", status: "running" },
		});
		releaseSummary.resolve();
		await waitForView(state, /Saved manual summary/);
		const done = await exchange(state, "GET", second);
		assert.equal(done.status, 200);
		assert.equal(objectBody(done.body).status, "compacted");
		assert.equal(typeof objectBody(done.body).entry, "number");
		assert.deepEqual(await exchange(state, "POST", second), done);
		assert.equal(faux.state.callCount, 3);
	},
);

for (const outcome of ["recovers", "still overflows"] as const) {
	void test(
		`context overflow ${outcome} with steers and follow-ups pending`,
		{ timeout: 10_000 },
		async (t) => {
			const state = await createState(t);
			const turnStarted = Promise.withResolvers<void>();
			const releaseTurn = Promise.withResolvers<void>();
			const summaryStarted = Promise.withResolvers<void>();
			const releaseSummary = Promise.withResolvers<void>();
			const faux = fauxProvider();
			const overflow = fauxAssistantMessage("", {
				stopReason: "error",
				errorMessage: "Requested token count exceeds the model's maximum context length of 131072 tokens",
			});
			faux.setResponses([
				fauxAssistantMessage("Old answer. ".repeat(64)),
				async () => {
					turnStarted.resolve();
					await releaseTurn.promise;
					return fauxAssistantMessage(
						[fauxToolCall("bash", { command: String.raw`printf 'once\n' >> overflow-effects.log` })],
						{ stopReason: "toolUse" },
					);
				},
				({ messages }) => {
					const prompt = JSON.stringify(messages);
					assert.match(prompt, /steer one.*steer two/);
					assert.doesNotMatch(prompt, /follow-up one|follow-up two|late steer/);
					return overflow;
				},
				async ({ messages }) => {
					assert.match(JSON.stringify(messages), /context summarization assistant/);
					summaryStarted.resolve();
					await releaseSummary.promise;
					return fauxAssistantMessage("Recovered history summary.");
				},
				({ messages }) => {
					const prompt = JSON.stringify(messages);
					assert.match(prompt, /Recovered history summary/);
					assert.match(prompt, /steer one.*steer two/);
					assert.doesNotMatch(prompt, /follow-up one|follow-up two|late steer/);
					return outcome === "recovers" ? fauxAssistantMessage("Active turn answered.") : overflow;
				},
				({ messages }) => {
					assert.match(JSON.stringify(messages), /follow-up one.*late steer/);
					assert.doesNotMatch(JSON.stringify(messages), /follow-up two/);
					return fauxAssistantMessage("First follow-up answered.");
				},
				({ messages }) => {
					assert.equal(messages.at(-1)?.content, "follow-up two");
					return fauxAssistantMessage("Second follow-up answered.");
				},
			]);
			const models = createModels();
			models.setProvider(faux.provider);
			const daemon = await startDaemon({
				directory: state.directory,
				models,
				agent: {
					cwd: state.directory,
					model: { provider: "faux", modelId: "faux-1" },
					compaction: { keepRecentTokens: 20 },
				},
				extensions: [],
			});
			state.workers.push(async () => {
				releaseTurn.resolve();
				releaseSummary.resolve();
				await daemon.close();
			});
			async function send(text: string, path = "/input") {
				return readId(await exchange(state, "POST", path, JSON.stringify({ text, requestId: text })), 202);
			}
			async function lookup(requestId: string) {
				const result = await exchange(state, "GET", promptLookup(requestId));
				assert.equal(result.status, 200);
				return objectBody(result.body);
			}
			await assertAnswered(state, await send("Old question"));
			const active = [await send("active turn")];
			await turnStarted.promise;
			active.push(await send("steer one", "/steer"), await send("steer two", "/steer"));
			const queued = [await send("follow-up one"), await send("follow-up two")];
			releaseTurn.resolve();
			await summaryStarted.promise;
			queued.push(await send("late steer", "/steer"));
			const view = objectBody((await exchange(state, "GET", "/view")).body);
			assert.equal(objectBody(view.progress).compacting, true);
			for (const id of ["active turn", "steer one", "steer two"]) {
				assert.equal((await lookup(id)).state, "running");
			}
			for (const id of ["follow-up one", "follow-up two", "late steer"]) {
				assert.equal((await lookup(id)).state, "queued");
			}
			releaseSummary.resolve();
			if (outcome === "recovers") {
				await Promise.all([...active, ...queued].map((id) => assertAnswered(state, id)));
				assert.equal(faux.state.callCount, 7);
			} else {
				const failed = await waitForView(state, /"phase":"failed"/);
				for (const id of ["active turn", "steer one", "steer two"]) {
					const prompt = await lookup(id);
					assert.equal(prompt.state, "failed");
					assert.equal(prompt.reason, "model_error");
					assert.equal(typeof prompt.entry, "number");
				}
				for (const id of ["follow-up one", "follow-up two", "late steer"]) {
					const prompt = await lookup(id);
					assert.equal(prompt.state, "failed");
					assert.equal(prompt.reason, "run_failed");
					assert.equal(prompt.entry, undefined);
					assert.ok(!userMessages(failed).includes(id));
				}
				assert.equal(faux.state.callCount, 5);
			}
			assert.equal(await readFile(join(state.directory, "overflow-effects.log"), "utf8"), "once\n");
		},
	);
}

void test(
	"a socket client can reconnect to a held receipt before and after transfer to Durable",
	{ timeout: 10_000 },
	async (t) => {
		const state = await createState(t);
		const { parentId, source, delivery } = await seedMergeBack(state);
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const model = fauxProvider();
		model.setResponses([
			async () => {
				started.resolve();
				await release.promise;
				return fauxAssistantMessage("Earlier done.");
			},
			(request) => {
				assert.match(JSON.stringify(request.messages), /First merge finding/);
				assert.doesNotMatch(JSON.stringify(request.messages), /Do not place/);
				return fauxAssistantMessage("Held prompt answered.");
			},
		]);
		const models = createModels();
		models.setProvider(model.provider);
		const daemon = await startDaemon({ directory: state.directory, models, agent: {}, extensions: [] });
		state.workers.push(async () => {
			release.resolve();
			await daemon.close();
		});
		const active = await submit(state);
		await started.promise;
		const running = await exchange(state, "POST", `/withdraw-prompt?requestId=${input.requestId}`);
		assert.equal(running.status, 409);
		assert.equal(objectBody(running.body).code, "prompt_already_placed");
		assert.equal(objectBody(running.body).id, active);
		assert.equal((await exchange(state, "POST", "/withdraw-prompt?requestId=missing")).status, 404);
		const queued = JSON.stringify({ text: "Do not place (Durable)", requestId: "queued" });
		const queuedId = readId(await exchange(state, "POST", "/input", queued), 202);
		assert.equal(typeof queuedId, "number");
		const nativeStopped = {
			status: 200,
			body: { id: queuedId, state: "stopped", submissionId: queuedId, reason: "aborted" },
		};
		assert.deepEqual(await exchange(state, "POST", "/withdraw-prompt?requestId=queued"), nativeStopped);
		assert.deepEqual(await exchange(state, "GET", promptLookup("queued")), nativeStopped);
		assert.equal(readId(await exchange(state, "POST", "/input", queued), 202), queuedId);
		await daemon.branches.deliverMergeBack(source.id, delivery, context);
		const held = JSON.stringify({ text: "Do not place (held)", requestId: "withdraw-held" });
		const heldResponse = await exchange(state, "POST", "/input", held);
		assert.equal(heldResponse.status, 202);
		const heldId = objectBody(heldResponse.body).id;
		assert.equal(typeof heldId, "string");
		const heldStopped = { status: 200, body: { id: heldId, state: "stopped", reason: "requested" } };
		assert.deepEqual(await exchange(state, "POST", "/withdraw-prompt?requestId=withdraw-held"), heldStopped);
		assert.deepEqual(await exchange(state, "GET", promptLookup("withdraw-held")), heldStopped);
		assert.deepEqual(await exchange(state, "POST", "/input", held), heldResponse);
		const payload = JSON.stringify({ text: "Later", requestId: "later/🌱" });
		const receipt = await exchange(state, "POST", "/input", payload);
		assert.equal(receipt.status, 202);
		const { id } = objectBody(receipt.body);
		assert.ok(typeof id === "string" && id.startsWith("held-"));
		assert.deepEqual(await exchange(state, "GET", `/submissions/${id}`), {
			status: 200,
			body: { status: "queued" },
		});
		assert.deepEqual(await exchange(state, "GET", promptLookup("later/🌱")), {
			status: 200,
			body: { id, state: "queued" },
		});
		assert.equal((await exchange(state, "GET", `/submissions/held-${parentId}-eg`)).status, 400);
		release.resolve();
		await assertAnswered(state, id);
		const recovered = objectBody((await exchange(state, "GET", promptLookup("later/🌱"))).body);
		assert.equal(recovered.state, "answered");
		assert.equal(recovered.id, id);
		assert.equal(typeof recovered.submissionId, "number");
		assert.deepEqual(await exchange(state, "POST", "/input", payload), receipt);
		assert.deepEqual(await exchange(state, "POST", "/withdraw-prompt?requestId=queued"), nativeStopped);
		assert.deepEqual(await exchange(state, "POST", "/withdraw-prompt?requestId=withdraw-held"), heldStopped);
		assert.equal(model.state.callCount, 2);
	},
);

void test(
	"SIGKILL after the tool result commits reuses it on the next daemon start",
	{ timeout: 10_000 },
	async (t) => {
		const state = await createState(t);
		const before = await startWorker(state, "crash");
		const blocked = before.waitFor("result-in-context");
		const id = await submit(state);
		await blocked;
		const view = await exchange(state, "GET", "/view");
		assert.equal(view.status, 200);
		assert.match(JSON.stringify(view.body), /Recorded\./);
		assert.doesNotMatch(JSON.stringify(view.body), /Recorded once\./);
		assert.equal(await readFile(join(state.directory, "effects.log"), "utf8"), "recorded\n");
		assert.deepEqual(await before.stop("SIGKILL"), { code: null, signal: "SIGKILL" });

		// Two clients try to start a replacement. Only one daemon can recover the socket and database.
		const clients = await Promise.all([bootWorker(state, "recover"), bootWorker(state, "recover")]);
		assert.deepEqual(clients.map((client) => client.status).sort(), ["ready", "writer-busy"]);
		await Promise.all(clients.map(() => assertAnswered(state, id)));
		await assertAnswered(state, id);
		assert.equal(await submit(state), id);
		await assertResult(state);
	},
);

void test("a second writer is rejected without disrupting the first", { timeout: 10_000 }, async (t) => {
	const state = await createState(t);
	const first = await startWorker(state, "demo");
	await assert.rejects(
		startDaemon({
			directory: state.directory,
			models: createModels(),
			agent: {},
			extensions: [],
		}),
		{ code: "EADDRINUSE" },
	);
	const id = await submit(state);
	await assertAnswered(state, id);
	await assertResult(state);
	assert.deepEqual(await first.stop("SIGTERM"), { code: 0, signal: null });
	await startWorker(state, "recover");
	await assertAnswered(state, id);
});

void test(
	"shutdown drops incomplete bodies and holds the writer until started requests finish",
	{ timeout: 10_000 },
	async (t) => {
		const state = await createState(t);
		const checkout = join(state.directory, "project");
		await mkdir(checkout);
		await fixtureGit(checkout, "init", "--quiet");
		const location = await resolveCheckout(checkout);
		const options = { directory: state.directory, models: createModels(), agent: {}, extensions: [] };
		const daemon = await startDaemon(options);
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const createSession = daemon.projects.createSession.bind(daemon.projects);
		t.mock.method(daemon.projects, "createSession", async (...args: Parameters<typeof createSession>) => {
			started.resolve();
			await release.promise;
			return createSession(...args);
		});
		state.workers.push(async () => {
			release.resolve();
			await daemon.close();
		});
		const creating = exchange(state, "POST", projectChats(checkout));
		const disconnected = assert.rejects(creating, { code: "ECONNRESET" });
		await started.promise;
		const partial = request({
			socketPath: state.socket,
			method: "POST",
			path: "/input",
			signal: state.signal,
			headers: { Expect: "100-continue", "Content-Length": "100" },
		});
		const partialClosed = assert.rejects(once(partial, "close"), { code: "ECONNRESET" });
		const continued = once(partial, "continue");
		partial.flushHeaders();
		await continued;
		await new Promise<void>((done) => {
			partial.write('{"text":', () => done());
		});
		const closing = daemon.close();
		assert.equal(daemon.close(), closing);
		await Promise.all([disconnected, partialClosed]);
		await assert.rejects(startDaemon(options), { code: "EADDRINUSE" });
		release.resolve();
		await closing;
		const reopened = await startDaemon(options);
		state.workers.push(reopened.close);
		assert.equal((await reopened.sessions.projectSessions(location.project, context)).length, 1);
		assert.doesNotMatch(JSON.stringify((await exchange(state, "GET", "/view")).body), /pi\.user/);
	},
);

void test("startup does not remove a non-socket file", { timeout: 10_000 }, async (t) => {
	const state = await createState(t);
	await writeFile(state.socket, "keep me");
	await assert.rejects(
		startDaemon({ directory: state.directory, models: createModels(), agent: {}, extensions: [] }),
		/non-socket/,
	);
	assert.equal(await readFile(state.socket, "utf8"), "keep me");
});

void test("invalid input is rejected without admission", { timeout: 10_000 }, async (t) => {
	const state = await createState(t);
	await startWorker(state, "demo");
	for (const body of ["{", JSON.stringify({ text: "missing request ID" })]) {
		assert.equal((await exchange(state, "POST", "/input", body)).status, 400);
	}
	assert.equal(
		(await exchange(state, "POST", "/input", JSON.stringify({ ...input, text: "x".repeat(65_536) }))).status,
		413,
	);
	const id = await submit(state);
	await assertAnswered(state, id);
	await assertResult(state);
});

void test(
	"SIGKILL after an unsafe effect but before its result does not replay the tool",
	{ timeout: 10_000 },
	async (t) => {
		const state = await createState(t);
		const before = await startWorker(state, "ambiguous");
		const effectWritten = before.waitFor("effect-written");
		const id = await submit(state);
		await effectWritten;
		assert.equal(await readFile(join(state.directory, "effects.log"), "utf8"), "recorded\n");
		const view = await exchange(state, "GET", "/view");
		assert.equal(view.status, 200);
		assert.doesNotMatch(JSON.stringify(view.body), /pi\.tool-result/);
		assert.deepEqual(await before.stop("SIGKILL"), { code: null, signal: "SIGKILL" });

		await startWorker(state, "recover-ambiguous");
		await assertAnswered(state, id);
		const resumed = await exchange(state, "GET", "/view");
		assert.match(JSON.stringify(resumed.body), /interrupted.*may have partially run/);
		assert.match(JSON.stringify(resumed.body), /Inspect the file before retrying/);
		assert.equal(await readFile(join(state.directory, "effects.log"), "utf8"), "recorded\n");
	},
);

void test(
	"linked checkouts share history even after one checkout is removed and the daemon restarts",
	{ timeout: 10_000 },
	async (t) => {
		const state = await createState(t);
		const main = join(state.directory, "main");
		const linked = join(state.directory, "linked");
		const unrelated = join(state.directory, "unrelated");
		const exec = promisify(execFile);
		const git = (...args: Array<string>) =>
			exec("git", args, {
				env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
			});
		await git("init", "--quiet", main);
		await git(
			"-C",
			main,
			"-c",
			"user.name=Nest",
			"-c",
			"user.email=nest@example.invalid",
			"commit",
			"--quiet",
			"--allow-empty",
			"-m",
			"initial",
		);
		await git("-C", main, "worktree", "add", "--quiet", "--detach", linked);
		await git("init", "--quiet", unrelated);
		const worker = await startWorker(state, "projects");
		const chats = [];
		for (const checkout of [main, linked]) {
			const created = await exchange(state, "POST", projectChats(checkout));
			const id = readId(created, 201);
			const submission = await submit(state, `/chats/${id}`);
			await assertAnswered(state, submission);
			assert.equal(await readFile(join(checkout, "effects.log"), "utf8"), "recorded\n");
			chats.push({ id, checkout });
		}
		for (const [checkout, expected] of [
			[main, chats],
			[linked, chats],
			[unrelated, []],
		] as const) {
			assert.deepEqual(await exchange(state, "GET", projectChats(checkout)), {
				status: 200,
				body: { chats: expected },
			});
		}
		await git("-C", main, "worktree", "remove", "--force", linked);
		assert.deepEqual(await worker.stop("SIGTERM"), { code: 0, signal: null });
		await startWorker(state, "projects");
		assert.deepEqual(await exchange(state, "GET", projectChats(main)), { status: 200, body: { chats } });
		const removedPath = `/chats/${chats[1].id}/view`;
		const reopened = await exchange(state, "GET", removedPath);
		assert.equal(reopened.status, 200);
		assert.match(JSON.stringify(reopened.body), /Recorded once\./);
		assert.deepEqual(await exchange(state, "GET", removedPath), reopened);
		await assert.rejects(readFile(join(linked, "effects.log")), { code: "ENOENT" });
		assert.equal(await readFile(join(main, "effects.log"), "utf8"), "recorded\n");
	},
);

void test(
	"reconnect pages a missed transcript gap without duplicate entries",
	{ timeout: 10_000 },
	async (t) => {
		const state = await createState(t);
		const worker = await startWorker(state, "long");
		const started = worker.waitFor("tool-started");
		const id = await submit(state);
		await started;
		const snapshot = readEntries(await exchange(state, "GET", "/view"));
		const lastSeen = snapshot.entries.at(-1)?.id;
		assert.ok(lastSeen);
		worker.release();
		await assertAnswered(state, id);
		const reconnected = await exchange(state, "GET", `/view?after=${lastSeen}`);
		const newest = readEntries(reconnected);
		assert.match(JSON.stringify(reconnected.body), /Recorded once\./);
		assert.ok(newest.before !== null && newest.before > lastSeen);
		assert.equal(newest.entries.length, 50);
		const missed = [];
		let before: number | null = newest.before;
		while (before !== null && before > lastSeen + 1) {
			const page = readEntries(await exchange(state, "GET", `/history?before=${before}`));
			missed.unshift(...page.entries.filter((entry) => entry.id > lastSeen).reverse());
			assert.ok(page.before === null || page.before < before);
			before = page.before;
		}
		const merged = [...snapshot.entries, ...missed, ...newest.entries];
		assert.deepEqual(
			merged.map((entry) => entry.id),
			[...new Set(merged.map((entry) => entry.id))].sort((a, b) => a - b),
		);
		assert.equal(merged.filter((entry) => entry.kind === "pi.tool-result").length, 65);
		const measured = new Set<number>();
		let cursor: number | null = null;
		do {
			const suffix: string = cursor === null ? "" : `?before=${cursor}`;
			const response = await exchange(state, "GET", `/measurements${suffix}`);
			assert.equal(response.status, 200);
			const { items, before: next } = objectBody(response.body);
			assert.ok(Array.isArray(items));
			for (const item of items) {
				const { entry, kind } = objectBody(item);
				assert.ok(typeof entry === "number" && (cursor === null || entry < cursor));
				if (kind === "tool") {
					assert.ok(!measured.has(entry));
					measured.add(entry);
				}
			}
			assert.ok(next === null || (typeof next === "number" && (cursor === null || next < cursor)));
			assert.doesNotMatch(JSON.stringify(items), /Recorded once|"content"|"arguments"/);
			cursor = next;
		} while (cursor !== null);
		assert.equal(measured.size, 65);
	},
);

void test(
	"live progress streams replaceable partial text and reconnects at the transcript tip",
	{ timeout: 10_000 },
	async (t) => {
		const state = await createState(t);
		const model = fauxProvider({ tokensPerSecond: 75, tokenSize: { min: 1, max: 1 } });
		const answer = "Live ".repeat(80).trim();
		model.setResponses([fauxAssistantMessage(answer)]);
		const models = createModels();
		models.setProvider(model.provider);
		const { provider, id: modelId } = model.getModel();
		const daemon = await startDaemon({
			directory: state.directory,
			models,
			agent: { model: { provider, modelId } },
			extensions: [],
		});
		state.workers.push(daemon.close);
		const first = await openProgress(state);
		const idle = await first.next();
		assert.equal(idle?.busy, false);
		const receipt = await submit(state);
		for (;;) {
			const frame = await first.next();
			assert.ok(frame, "connection remains open until partial output arrives");
			assert.equal(frame.failure, null);
			if (frame.generation && objectBody(frame.generation).text) {
				assert.equal(frame.busy, true);
				const text = objectBody(frame.generation).text;
				assert.ok(typeof text === "string" && text.length < answer.length && answer.startsWith(text));
				break;
			}
		}
		first.close();
		await assertAnswered(state, receipt);
		const reconnect = await openProgress(state);
		const final = await reconnect.next();
		assert.equal(final?.generation, null);
		const view = readEntries(await exchange(state, "GET", "/view"));
		assert.equal(final.latestEntry, view.entries.at(-1)?.id);
		await daemon.close();
	},
);

void test("steering waits for both calls in a sequential tool round", { timeout: 10_000 }, async (t) => {
	const state = await createState(t);
	const worker = await startWorker(state, "round");
	const started = worker.waitFor("tool-started");
	const original = await submit(state);
	await started;
	const steering = readId(
		await exchange(
			state,
			"POST",
			"/steer",
			JSON.stringify({ text: "Change direction.", requestId: "steer" }),
		),
		202,
	);
	await assert.rejects(readFile(join(state.directory, "effects.log")), { code: "ENOENT" });
	worker.release();
	await assertAnswered(state, original);
	await assertAnswered(state, steering);
	assert.match(
		JSON.stringify((await exchange(state, "GET", "/view")).body),
		/Steering applied after both tool results/,
	);
	assert.equal(await readFile(join(state.directory, "effects.log"), "utf8"), "recorded\n");
});

void test(
	"Stop interrupts a foreground tool and withdraws a queued prompt",
	{ timeout: 10_000 },
	async (t) => {
		const state = await createState(t);
		const worker = await startWorker(state, "round");
		const started = worker.waitFor("tool-started");
		const original = await submit(state);
		await started;
		const queued = readId(
			await exchange(state, "POST", "/input", JSON.stringify({ text: "Run next.", requestId: "queued" })),
			202,
		);
		assert.equal((await exchange(state, "POST", "/stop")).status, 200);
		for (const id of [original, queued]) {
			const submission = await exchange(state, "GET", `/submissions/${id}`);
			assert.equal(submission.status, 200);
			const record = objectBody(submission.body);
			assert.equal(record.status, "unanswered");
			assert.equal(record.reason, "aborted");
		}
		await assert.rejects(readFile(join(state.directory, "effects.log")), { code: "ENOENT" });
	},
);

void test(
	"fast Bash returns in the foreground without a discoverable job",
	{ timeout: 10_000 },
	async (t) => {
		const state = await createState(t);
		await startWorker(state, "bash-fast");
		const id = await submit(state);
		await assertAnswered(state, id);
		assert.deepEqual(await exchange(state, "GET", "/jobs"), { status: 200, body: { jobs: {} } });
		const view = await exchange(state, "GET", "/view");
		assert.match(JSON.stringify(view.body), /Bash returned in the foreground/);
		assert.match(await readFile(join(state.directory, "bash-launches"), "utf8"), /^\d+\n$/);
	},
);

void test("Stop before Bash handoff kills the process and creates no job", { timeout: 10_000 }, async (t) => {
	const state = await createState(t);
	await startWorker(state, "bash-stop");
	const id = await submit(state);
	const pid = await bashPid(state);
	assert.equal((await exchange(state, "POST", "/stop")).status, 200);
	const record = objectBody((await exchange(state, "GET", `/submissions/${id}`)).body);
	assert.equal(record.status, "unanswered");
	assert.equal(record.reason, "aborted");
	assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
	assert.deepEqual(await exchange(state, "GET", "/jobs"), { status: 200, body: { jobs: {} } });
});

void test(
	"reconnect discovers the running Bash job when Stop suppresses its tool reply",
	{ timeout: 10_000 },
	async (t) => {
		const state = await createState(t);
		const worker = await startWorker(state, "bash-handoff");
		const committed = worker.waitFor("bash-handoff-committed");
		const id = await submit(state);
		await committed;
		const pid = await bashPid(state);
		assert.equal((await exchange(state, "POST", "/stop")).status, 200);
		const record = objectBody((await exchange(state, "GET", `/submissions/${id}`)).body);
		assert.equal(record.status, "unanswered");
		assert.equal(record.reason, "aborted");
		const stopped = await exchange(state, "GET", "/view");
		assert.doesNotMatch(JSON.stringify(stopped.body), /Its result will arrive as a follow-up/);

		const [jobId, job] = await onlyBashJob(state);
		assert.deepEqual(job, { state: "running" });
		assert.doesNotThrow(() => process.kill(pid, 0));
		await writeFile(join(state.directory, "bash-release"), "");

		const view = await waitForView(state, /Bash follow-up received/);
		const report = `[Bash job ${jobId}] Bash exited with code 0.\nfinished pid=${pid}\n`;
		assert.equal(userMessages(view).filter((message) => message === report).length, 1);
		assert.deepEqual(await exchange(state, "GET", "/jobs"), {
			status: 200,
			body: { jobs: { [jobId]: { state: "completed", exitCode: 0 } } },
		});
		assert.equal(await readFile(join(state.directory, "bash-launches"), "utf8"), `${pid}\n`);
	},
);

void test(
	"Bash completion queues behind a busy turn instead of steering it",
	{ timeout: 10_000 },
	async (t) => {
		const state = await createState(t);
		const worker = await startWorker(state, "bash-busy");
		const holding = worker.waitFor("tool-started");
		const id = await submit(state);
		await holding;
		const pid = await bashPid(state);
		const [jobId] = await onlyBashJob(state);
		await writeFile(join(state.directory, "bash-release"), "");
		for (;;) {
			const [, job] = await onlyBashJob(state);
			if (objectBody(job).state === "completed") {
				break;
			}
			await delay(10, undefined, { signal: state.signal });
		}
		const current = await exchange(state, "GET", "/view");
		assert.equal(current.status, 200);
		const report = `[Bash job ${jobId}] Bash exited with code 0.\nfinished pid=${pid}\n`;
		assert.ok(!userMessages(objectBody(current.body)).includes(report));
		worker.release();
		await assertAnswered(state, id);
		const done = await waitForView(state, /Bash follow-up received/);
		assert.equal(userMessages(done).filter((text) => text === report).length, 1);
	},
);

void test(
	"a Bash report waits behind an accepted merge-back and ahead of later input",
	{ timeout: 10_000 },
	async (t) => {
		const state = await createState(t);
		const { parentId, source, delivery } = await seedMergeBack(state);
		const busy = Promise.withResolvers<void>();
		const finishTurn = Promise.withResolvers<void>();
		const model = fauxProvider();
		model.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("bash", {
						command: "while [[ ! -e bash-release ]]; do sleep 0.02; done; printf done",
					}),
				],
				{ stopReason: "toolUse" },
			),
			async (request) => {
				assert.match(JSON.stringify(request.messages.at(-1)?.content), /Bash job \d+ is running/);
				busy.resolve();
				await finishTurn.promise;
				return fauxAssistantMessage("Original turn finished.");
			},
			(request) => {
				assert.match(JSON.stringify(request.messages), /First merge finding/);
				assert.match(String(request.messages.at(-1)?.content), /^\[Bash job \d+\] Bash exited with code 0/);
				return fauxAssistantMessage("Report answered.");
			},
			(request) => {
				assert.equal(request.messages.at(-1)?.content, "Later input");
				assert.match(JSON.stringify(request.messages), /Report answered/);
				return fauxAssistantMessage("Later input answered.");
			},
		]);
		const models = createModels();
		models.setProvider(model.provider);
		const daemon = await startDaemon({
			directory: state.directory,
			models,
			agent: { cwd: state.directory },
			bashHandoffMs: 25,
			extensions: [],
		});
		const releaseFile = join(state.directory, "bash-release");
		state.workers.push(async () => {
			finishTurn.resolve();
			await writeFile(releaseFile, "");
			await daemon.close();
		});
		const original = await submit(state);
		await busy.promise;
		const [jobId] = await onlyBashJob(state);
		assert.deepEqual(await daemon.branches.deliverMergeBack(source.id, delivery, context), {
			status: "queued",
		});
		await writeFile(releaseFile, "");
		for (;;) {
			const [, job] = await onlyBashJob(state);
			if (objectBody(job).state === "completed") {
				break;
			}
			await delay(10, undefined, { signal: state.signal });
		}
		const reportKey = `nest.bash-report:${jobId}`;
		assert.deepEqual(await daemon.branches.heldPromptStatus(parentId, reportKey, context), {
			status: "queued",
		});
		const later = await exchange(
			state,
			"POST",
			"/input",
			JSON.stringify({ text: "Later input", requestId: "later" }),
		);
		assert.equal(later.status, 202);
		const { id } = objectBody(later.body);
		assert.ok(typeof id === "string");
		finishTurn.resolve();
		await assertAnswered(state, original);
		await assertAnswered(state, id);
		const view = await waitForView(state, /Later input answered/);
		assert.equal(
			userMessages(view).filter((text) => text === `[Bash job ${jobId}] Bash exited with code 0.\ndone`)
				.length,
			1,
		);
	},
);

void test(
	"cancelling a handed-off Bash job leaves the active turn running and reports once",
	{ timeout: 10_000 },
	async (t) => {
		const state = await createState(t);
		const afterHandoff = Promise.withResolvers<void>();
		const releaseTurn = Promise.withResolvers<void>();
		const faux = fauxProvider();
		faux.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("bash", {
						command: "while [[ ! -e release-job ]]; do sleep 0.02; done; printf done > job-finished",
					}),
				],
				{ stopReason: "toolUse" },
			),
			async ({ messages }) => {
				assert.match(JSON.stringify(messages.at(-1)), /Bash job \d+ is running/);
				afterHandoff.resolve();
				await releaseTurn.promise;
				return fauxAssistantMessage("Foreground completed normally.");
			},
			({ messages }) => {
				assert.match(String(messages.at(-1)?.content), /\[Bash job \d+\] Bash job was cancelled\./);
				return fauxAssistantMessage("Noted job cancellation.");
			},
		]);
		const models = createModels();
		models.setProvider(faux.provider);
		const daemon = await startDaemon({
			directory: state.directory,
			models,
			agent: { cwd: state.directory, model: { provider: "faux", modelId: "faux-1" } },
			extensions: [],
			bashHandoffMs: 25,
		});
		state.workers.push(async () => {
			releaseTurn.resolve();
			await writeFile(join(state.directory, "release-job"), "");
			await daemon.close();
		});
		const receipt = await submit(state);
		await afterHandoff.promise;
		const [jobId, running] = await onlyBashJob(state);
		assert.deepEqual(running, { state: "running" });
		const cancel = `/jobs/${jobId}/cancel`;
		assert.equal((await exchange(state, "POST", `/chats/999999${cancel}`)).status, 404);
		const cancelled = await exchange(state, "POST", cancel);
		assert.deepEqual(cancelled, {
			status: 200,
			body: { state: "cancelled", message: "Bash job was cancelled." },
		});
		assert.deepEqual(await exchange(state, "POST", cancel), cancelled);
		assert.equal(
			objectBody((await exchange(state, "GET", promptLookup(input.requestId))).body).state,
			"running",
		);
		assert.equal(faux.state.callCount, 2);
		releaseTurn.resolve();
		await assertAnswered(state, receipt);
		await waitForView(state, /Noted job cancellation/);
		assert.equal(faux.state.callCount, 3);
		await assert.rejects(readFile(join(state.directory, "job-finished")), { code: "ENOENT" });
	},
);

void test(
	"restart marks a handed-off Bash job interrupted rather than relaunching it",
	{ timeout: 10_000 },
	async (t) => {
		const state = await createState(t);
		const worker = await startWorker(state, "bash-handoff");
		const committed = worker.waitFor("bash-handoff-committed");
		await submit(state);
		await committed;
		const pid = await bashPid(state);
		assert.equal((await exchange(state, "POST", "/stop")).status, 200);
		const [jobId] = await onlyBashJob(state);
		const acknowledge = `/jobs/${jobId}/acknowledge`;
		assert.equal((await exchange(state, "POST", acknowledge)).status, 404);
		assert.deepEqual(await worker.stop("SIGKILL"), { code: null, signal: "SIGKILL" });
		await startWorker(state, "bash-recover");
		await waitForView(state, /Interrupted Bash follow-up received/);
		const [recoveredId, job] = await onlyBashJob(state);
		assert.equal(recoveredId, jobId);
		assert.equal(objectBody(job).state, "interrupted");
		assert.equal(await readFile(join(state.directory, "bash-launches"), "utf8"), `${pid}\n`);
		// The OS process is not recovered by Nest; release the fixture if it survived the kill.
		await writeFile(join(state.directory, "bash-release"), "");
		assert.equal((await exchange(state, "POST", `/chats/999999${acknowledge}`)).status, 404);
		const acknowledged = await exchange(state, "POST", acknowledge);
		assert.deepEqual(acknowledged, { status: 200, body: { ...objectBody(job), acknowledged: true } });
		assert.deepEqual(await exchange(state, "POST", acknowledge), acknowledged);
		assert.deepEqual((await onlyBashJob(state))[1], acknowledged.body);
	},
);

void test(
	"session titles are set through a fork, persisted, and shown in project history",
	{ timeout: 10_000 },
	async (t) => {
		const state = await createState(t);
		const checkout = join(state.directory, "project");
		await mkdir(checkout);
		await fixtureGit(checkout, "init", "--quiet");
		const options = { directory: state.directory, models: createModels(), agent: {}, extensions: [] };
		const initial = await startDaemon(options);
		state.workers.push(initial.close);
		const list = projectChats(checkout);
		const root = readId(await exchange(state, "POST", list), 201);
		const forked = await exchange(state, "POST", `/chats/${root}/fork?point=start&requestId=child`);
		assert.equal(forked.status, 200);
		const child = objectBody(forked.body).branch;
		assert.equal(typeof child, "number");
		const path = `/chats/${child}/title`;
		const renamed = await exchange(state, "POST", path, JSON.stringify({ title: "  Release notes  " }));
		assert.deepEqual(renamed, { status: 200, body: { root, title: "Release notes" } });
		const invalid = await exchange(state, "POST", path, JSON.stringify({ title: "Release\u2028notes" }));
		assert.equal(invalid.status, 422);
		assert.equal(objectBody(invalid.body).code, "invalid_session_title");
		assert.equal(
			(await exchange(state, "POST", "/chats/999999/title", JSON.stringify({ title: null }))).status,
			404,
		);
		await initial.close();
		const reopened = await startDaemon(options);
		state.workers.push(reopened.close);
		assert.equal(
			objectBody((await exchange(state, "GET", `/chats/${root}/tree`)).body).title,
			"Release notes",
		);
		assert.deepEqual((await exchange(state, "GET", list)).body, {
			chats: [{ id: root, checkout, title: "Release notes" }],
		});
		assert.deepEqual(await exchange(state, "POST", path, JSON.stringify({ title: null })), {
			status: 200,
			body: null,
		});
		assert.deepEqual((await exchange(state, "GET", list)).body, { chats: [{ id: root, checkout }] });
	},
);

void test(
	"checkout inspection and settlement work across branches and survive reconnect",
	{ timeout: 10_000 },
	async (t) => {
		const state = await createState(t);
		const checkout = join(state.directory, "project");
		await mkdir(checkout);
		await fixtureGit(checkout, "init", "--quiet");
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const faux = fauxProvider();
		faux.setResponses([
			async () => {
				started.resolve();
				await release.promise;
				return fauxAssistantMessage("Claimed turn done.");
			},
			fauxAssistantMessage("Contender done."),
		]);
		const models = createModels();
		models.setProvider(faux.provider);
		const daemon = await startDaemon({
			directory: state.directory,
			models,
			agent: { model: { provider: "faux", modelId: "faux-1" } },
			extensions: [],
		});
		state.workers.push(async () => {
			release.resolve();
			await daemon.close();
		});
		const first = readId(await exchange(state, "POST", projectChats(checkout)), 201);
		const second = readId(await exchange(state, "POST", projectChats(checkout)), 201);
		const branchPrefix = `/chats/${first}`;
		const secondPrefix = `/chats/${second}`;
		const forked = await exchange(state, "POST", `${branchPrefix}/fork?requestId=branch&point=start`);
		assert.equal(forked.status, 200);
		const child = objectBody(forked.body).branch;
		assert.equal(typeof child, "number");
		const childPrefix = `/chats/${child}`;
		assert.equal((await exchange(state, "GET", "/checkout")).status, 422);
		assert.equal((await exchange(state, "GET", "/chats/999999/checkout")).status, 404);
		assert.equal(
			(await exchange(state, "POST", `/project/enable-worktrees?${new URLSearchParams({ checkout })}`))
				.status,
			200,
		);
		const inspect = { session: first, checkout, holder: null, removal: null, settlement: null };
		assert.deepEqual(await exchange(state, "GET", `${childPrefix}/checkout`), { status: 200, body: inspect });
		const active = await submit(state, childPrefix);
		await started.promise;
		const blocked = await exchange(state, "POST", `${secondPrefix}/input`, JSON.stringify(input));
		assert.equal(blocked.status, 409);
		assert.equal(objectBody(blocked.body).holder, first);
		assert.deepEqual(await exchange(state, "GET", `${secondPrefix}/checkout`), {
			status: 200,
			body: { ...inspect, session: second, holder: first },
		});
		const loopSpec = JSON.stringify({
			revision: 0,
			intervalMs: 60_000,
			instruction: "Check fixture progress",
		});
		const armed = await exchange(state, "POST", `${childPrefix}/loop`, loopSpec);
		assert.equal(armed.status, 200);
		assert.equal(objectBody(armed.body).status, "waiting");
		const unfenced = await exchange(state, "POST", `${secondPrefix}/loop`, loopSpec);
		assert.equal(unfenced.status, 409);
		assert.equal(objectBody(unfenced.body).code, "loop_unavailable");
		const goalSpec = JSON.stringify({
			action: "set",
			revision: 0,
			objective: "Inspect fixture",
			maxTurns: 2,
		});
		const goal = await exchange(state, "POST", `${childPrefix}/goal`, goalSpec);
		assert.equal(goal.status, 200);
		assert.equal(objectBody(goal.body).turns, 0);
		const conflictingGoal = await exchange(state, "POST", `${secondPrefix}/goal`, goalSpec);
		assert.equal(conflictingGoal.status, 409);
		assert.equal(objectBody(conflictingGoal.body).code, "goal_unavailable");
		const suffix = "/settlement?requestId=release";
		assert.equal((await exchange(state, "POST", `${childPrefix}/settlement`)).status, 400);
		assert.equal((await exchange(state, "GET", `${childPrefix}${suffix}`)).status, 404);
		assert.deepEqual(await exchange(state, "POST", `${childPrefix}${suffix}`), {
			status: 202,
			body: { status: "waiting" },
		});
		assert.deepEqual(await exchange(state, "GET", `${branchPrefix}${suffix}`), {
			status: 200,
			body: { status: "waiting" },
		});
		assert.deepEqual(await exchange(state, "GET", `${childPrefix}/checkout`), {
			status: 200,
			body: { ...inspect, holder: first, settlement: { requestId: "release", status: "waiting" } },
		});
		assert.deepEqual(await exchange(state, "POST", `${branchPrefix}/settlement?requestId=another`), {
			status: 409,
			body: { code: "settlement_pending", requestId: "release" },
		});
		release.resolve();
		await assertAnswered(state, active);
		for (;;) {
			const result = await exchange(state, "GET", `${branchPrefix}${suffix}`);
			assert.equal(result.status, 200);
			if (objectBody(result.body).status === "settled") {
				break;
			}
			assert.deepEqual(result.body, { status: "waiting" });
			await delay(10, undefined, { signal: state.signal });
		}
		assert.deepEqual(await exchange(state, "GET", `${childPrefix}/checkout`), { status: 200, body: inspect });
		const paused = objectBody((await exchange(state, "GET", `${childPrefix}/loop`)).body);
		assert.equal(paused.status, "paused");
		assert.equal(paused.reason, "settlement");
		const pausedGoal = objectBody((await exchange(state, "GET", `${childPrefix}/goal`)).body);
		assert.equal(pausedGoal.status, "paused");
		assert.equal(pausedGoal.reason, "settlement");
		assert.equal(pausedGoal.turns, 0);
		await assertAnswered(state, await submit(state, secondPrefix));
		assert.deepEqual(await exchange(state, "POST", `${childPrefix}${suffix}`), {
			status: 200,
			body: { status: "settled" },
		});
		assert.equal(objectBody((await exchange(state, "GET", `${childPrefix}/checkout`)).body).holder, second);
	},
);

void test(
	"historical forks can read their inherited turn files from the recorded worktree",
	{ timeout: 10_000 },
	async (t) => {
		const state = await createState(t);
		const project = join(state.directory, "project");
		await mkdir(project);
		await fixtureGit(project, "init", "--quiet");
		await fixtureGit(
			project,
			"-c",
			"user.name=Nest",
			"-c",
			"user.email=nest@example.invalid",
			"commit",
			"--allow-empty",
			"-qm",
			"Base",
		);
		const faux = fauxProvider();
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("bash", { command: "printf changed > 'new file'" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("Changed a file."),
			fauxAssistantMessage("No changes."),
		]);
		const models = createModels();
		models.setProvider(faux.provider);
		const options = {
			directory: state.directory,
			models,
			agent: { model: { provider: "faux", modelId: "faux-1" } },
			extensions: [],
		};
		const daemon = await startDaemon(options);
		state.workers.push(daemon.close);
		assert.equal(
			(
				await exchange(
					state,
					"POST",
					`/project/enable-worktrees?${new URLSearchParams({ checkout: project })}`,
				)
			).status,
			200,
		);
		const created = await exchange(state, "POST", projectChats(project));
		const id = readId(created, 201);
		const { checkout } = objectBody(created.body);
		assert.ok(typeof checkout === "string" && checkout !== project);
		const source = `/chats/${id}`;
		async function finishedTurn(requestId: string) {
			const submission = readId(
				await exchange(state, "POST", `${source}/input`, JSON.stringify({ text: requestId, requestId })),
				202,
			);
			await assertAnswered(state, submission);
			const { answer, entry } = objectBody(
				(await exchange(state, "GET", `${source}${promptLookup(requestId)}`)).body,
			);
			assert.ok(typeof answer === "number" && typeof entry === "number");
			const suffix = `/turn-files?last=${answer}`;
			for (;;) {
				const response = await exchange(state, "GET", `${source}${suffix}`);
				if (response.status === 200) {
					return { answer, entry, suffix, response };
				}
				assert.equal(response.status, 404);
				await delay(10, undefined, { signal: state.signal });
			}
		}
		const changed = await finishedTurn("Make a change");
		const unchanged = await finishedTurn("No changes");
		const observation = objectBody(changed.response.body);
		assert.ok(typeof observation.entry === "number" && observation.entry > changed.answer);
		assert.deepEqual(observation, {
			entry: observation.entry,
			source: id,
			checkout,
			first: changed.entry,
			last: changed.answer,
			status: "sampled",
			files: [{ path: "new file", change: "added" }],
		});
		assert.deepEqual(objectBody(unchanged.response.body).files, []);
		assert.equal(objectBody(unchanged.response.body).status, "sampled");
		assert.equal(
			(await exchange(state, "GET", `${source}/turn-files?last=${changed.answer}&last=${unchanged.answer}`))
				.status,
			400,
		);
		assert.equal((await exchange(state, "GET", changed.suffix)).status, 404);
		const fork = await exchange(state, "POST", `${source}/fork?requestId=historic&point=${changed.answer}`);
		assert.equal(fork.status, 200);
		const forkId = objectBody(fork.body).branch;
		assert.equal(typeof forkId, "number");
		assert.equal(objectBody(fork.body).at, changed.answer);
		await daemon.close();
		await rm(checkout, { recursive: true });
		const reopened = await startDaemon(options);
		state.workers.push(reopened.close);
		assert.deepEqual(await exchange(state, "GET", `/chats/${forkId}${changed.suffix}`), changed.response);
		assert.equal((await exchange(state, "GET", `/chats/${forkId}${unchanged.suffix}`)).status, 404);
		const parentUsage = await exchange(state, "GET", `${source}/usage`);
		assert.equal(parentUsage.status, 200);
		assert.ok(objectBody(objectBody(parentUsage.body).usage).models);
		const forkUsage = await exchange(state, "GET", `/chats/${forkId}/usage`);
		assert.deepEqual(forkUsage, { status: 200, body: { usage: { models: {}, tools: {} } } });
		const inherited = await exchange(state, "GET", `/chats/${forkId}/measurements`);
		assert.equal(inherited.status, 200);
		const { items } = objectBody(inherited.body);
		assert.ok(Array.isArray(items) && items.some((item) => objectBody(item).entry === changed.answer));
		assert.ok(items.every((item) => objectBody(item).conversation === id));
		assert.equal(faux.state.callCount, 3);
	},
);

void test(
	"the existing project creation route provisions a fresh checkout only when claims are enabled",
	{ timeout: 10_000 },
	async (t) => {
		const state = await createState(t);
		const original = join(state.directory, "project");
		await mkdir(original);
		await fixtureGit(original, "init", "--quiet", "-b", "main");
		await writeFile(join(original, "base.txt"), "saved base\n");
		await fixtureGit(original, "add", "base.txt");
		await fixtureGit(
			original,
			"-c",
			"user.name=Nest",
			"-c",
			"user.email=nest@example.invalid",
			"commit",
			"-m",
			"saved base",
		);
		await fixtureGit(original, "branch", "saved");
		await writeFile(join(original, "base.txt"), "main base\n");
		await fixtureGit(
			original,
			"-c",
			"user.name=Nest",
			"-c",
			"user.email=nest@example.invalid",
			"commit",
			"-am",
			"main base",
		);
		const location = await resolveCheckout(original);
		const options = { directory: state.directory, models: createModels(), agent: {}, extensions: [] };
		const daemon = await startDaemon(options);
		state.workers.push(daemon.close);
		const shared = await exchange(state, "POST", projectChats(original));
		assert.equal(shared.status, 201);
		assert.equal(objectBody(shared.body).checkout, original);
		const explicitBase = JSON.stringify({ base: { kind: "local", branch: "main" } });
		const overridePath = `${projectChats(original)}&requestId=override`;
		const sharedOverride = await exchange(state, "POST", overridePath, explicitBase);
		assert.equal(sharedOverride.status, 422);
		assert.equal(objectBody(sharedOverride.body).code, "base_requires_worktree_mode");
		assert.deepEqual(await daemon.projects.enableClaims(location, context), { status: "enabled" });
		await daemon.projects.setDefaultBase(location, { kind: "local", branch: "missing" }, context);
		const rejected = await exchange(state, "POST", projectChats(original));
		assert.equal(rejected.status, 422);
		assert.deepEqual(objectBody(rejected.body), {
			error: "Could not resolve and pin the requested worktree base",
		});
		assert.equal((await daemon.sessions.projectSessions(location.project, context)).length, 1);
		await daemon.projects.setDefaultBase(location, { kind: "local", branch: "saved" }, context);
		const created = await exchange(state, "POST", projectChats(original));
		assert.equal(created.status, 201);
		const { checkout } = objectBody(created.body);
		assert.ok(typeof checkout === "string" && checkout.startsWith(join(state.directory, "worktrees") + "/"));
		assert.equal((await resolveCheckout(checkout)).project, location.project);
		assert.equal(await readFile(join(checkout, "base.txt"), "utf8"), "saved base\n");
		assert.equal(await readFile(join(original, "base.txt"), "utf8"), "main base\n");
		assert.deepEqual(objectBody(created.body).base, {
			reason: "explicit-local",
			ref: "refs/heads/saved",
			commit: (await fixtureGit(original, "rev-parse", "saved")).trim(),
		});
		const receipt = await exchange(state, "POST", overridePath, explicitBase);
		assert.equal(receipt.status, 201);
		const override = objectBody(receipt.body);
		assert.ok(typeof override.checkout === "string");
		assert.equal(await readFile(join(override.checkout, "base.txt"), "utf8"), "main base\n");
		assert.deepEqual(override.base, {
			reason: "explicit-local",
			ref: "refs/heads/main",
			commit: (await fixtureGit(original, "rev-parse", "main")).trim(),
		});
		assert.deepEqual(await daemon.projects.checkoutPolicy(location, context), {
			mode: "worktree",
			base: { kind: "local", branch: "saved" },
		});
		assert.equal(
			(
				await exchange(
					state,
					"POST",
					overridePath,
					JSON.stringify({ base: { kind: "local", branch: "saved" } }),
				)
			).status,
			409,
		);
		await daemon.close();
		const reopened = await startDaemon(options);
		state.workers.push(reopened.close);
		assert.deepEqual(await exchange(state, "POST", overridePath, explicitBase), receipt);
		assert.equal(
			(await reopened.projects.provisionStatus(location, "override", context))?.phase,
			"registered",
		);
		assert.equal((await reopened.sessions.projectSessions(location.project, context)).length, 3);
		const sharedId = readId(shared, 201);
		assert.deepEqual(await exchange(state, "POST", `/chats/${sharedId}/remove-worktree`), {
			status: 422,
			body: { status: "not-provisioned" },
		});
		const newId = readId(created, 201);
		const removal = `/chats/${newId}/remove-worktree`;
		assert.deepEqual(await exchange(state, "POST", removal), {
			status: 409,
			body: { status: "claimed", holder: newId },
		});
		const settle = `/chats/${newId}/settlement?requestId=cleanup`;
		assert.equal((await exchange(state, "POST", settle)).status, 202);
		for (;;) {
			const status = await exchange(state, "GET", settle);
			assert.equal(status.status, 200);
			if (objectBody(status.body).status === "settled") {
				break;
			}
			assert.deepEqual(status.body, { status: "waiting" });
			await delay(10, undefined, { signal: state.signal });
		}
		const marker = (await fixtureGit(original, "worktree", "list", "--porcelain", "-z"))
			.split("\0\0")
			.find((record) => record.startsWith(`worktree ${checkout}\0`))
			?.split("\0")
			.find((field) => field.startsWith("locked nest-worktree:"));
		assert.ok(marker);
		await fixtureGit(original, "worktree", "unlock", "--", checkout);
		const unverified = await exchange(state, "POST", removal);
		assert.equal(unverified.status, 409);
		assert.equal(objectBody(unverified.body).status, "unverified");
		assert.equal(
			objectBody((await exchange(state, "GET", `/chats/${newId}/checkout`)).body).removal,
			"removing",
		);
		assert.equal((await exchange(state, "POST", `/chats/${newId}/input`, JSON.stringify(input))).status, 409);
		assert.equal(await readFile(join(checkout, "base.txt"), "utf8"), "saved base\n");
		await fixtureGit(
			original,
			"worktree",
			"lock",
			"--reason",
			marker.slice("locked ".length),
			"--",
			checkout,
		);
		const removed = { status: 200, body: { status: "removed" } };
		assert.deepEqual(await exchange(state, "POST", removal), removed);
		assert.deepEqual(await exchange(state, "POST", removal), removed);
		assert.equal(
			objectBody((await exchange(state, "GET", `/chats/${newId}/checkout`)).body).removal,
			"removed",
		);
		assert.equal((await exchange(state, "GET", `/chats/${newId}/history`)).status, 200);
		await assert.rejects(readFile(join(checkout, "base.txt")), { code: "ENOENT" });
	},
);

type JsonValue = string | number | boolean | null | Array<JsonValue> | JsonObject;
type JsonObject = { [key: string]: JsonValue | undefined };
type SocketResponse = { status: number | undefined; body: JsonValue };

function userMessages(view: JsonObject) {
	assert.ok(Array.isArray(view.entries));
	return view.entries
		.flatMap((entry: JsonValue) => {
			const { model } = objectBody(entry);
			return Array.isArray(model) ? model.map(objectBody) : [];
		})
		.filter((message) => message.role === "user")
		.map((message) => message.content);
}

async function onlyBashJob(state: State) {
	const response = await exchange(state, "GET", "/jobs");
	assert.equal(response.status, 200);
	const jobs = Object.entries(objectBody(objectBody(response.body).jobs));
	assert.equal(jobs.length, 1);
	assert.match(jobs[0][0], /^\d+$/);
	return jobs[0];
}

async function bashPid(state: State): Promise<number> {
	for (;;) {
		const text = await readFile(join(state.directory, "bash-launches"), "utf8").catch((error: unknown) => {
			if (!error || typeof error !== "object" || !("code" in error) || error.code !== "ENOENT") {
				throw error;
			}
			return "";
		});
		if (text.endsWith("\n")) {
			assert.match(text, /^\d+\n$/);
			return Number(text.trim());
		}
		await delay(10, undefined, { signal: state.signal });
	}
}

async function waitForView(state: State, match: RegExp) {
	for (;;) {
		const response = await exchange(state, "GET", "/view");
		assert.equal(response.status, 200);
		if (match.test(JSON.stringify(response.body))) {
			return objectBody(response.body);
		}
		await delay(10, undefined, { signal: state.signal });
	}
}

function promptLookup(requestId: string): string {
	return `/prompt?${new URLSearchParams({ requestId })}`;
}

function projectChats(checkout: string): string {
	return `/project/chats?${new URLSearchParams({ checkout })}`;
}

function readEntries(response: SocketResponse) {
	assert.equal(response.status, 200);
	const body = objectBody(response.body);
	assert.ok(Array.isArray(body.entries));
	const entries = body.entries.map((value: JsonValue) => {
		const entry = objectBody(value);
		assert.ok(typeof entry.id === "number" && typeof entry.kind === "string");
		return { id: entry.id, kind: entry.kind };
	});
	assert.ok(body.before === null || body.before === undefined || typeof body.before === "number");
	return { entries, before: body.before ?? null };
}

function objectBody(value: JsonValue | undefined): JsonObject {
	assert.ok(value && typeof value === "object" && !Array.isArray(value));
	return value;
}

type State = Awaited<ReturnType<typeof createState>>;
type Mode =
	| "demo"
	| "detach"
	| "crash"
	| "recover"
	| "ambiguous"
	| "recover-ambiguous"
	| "projects"
	| "long"
	| "round"
	| "bash-fast"
	| "bash-stop"
	| "bash-handoff"
	| "bash-busy"
	| "bash-recover";

async function createState(t: TestContext) {
	const directory = await mkdtemp(join(await realpath(tmpdir()), "nest-daemon-"));
	const controller = new AbortController();
	const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(7000)]);
	const workers: Array<() => Promise<void>> = [];
	t.after(async () => {
		controller.abort();
		await Promise.all(workers.map((stop) => stop()));
		await rm(directory, { recursive: true, force: true });
	});
	return { directory, socket: join(directory, "nest.sock"), signal, workers };
}

async function seedMergeBack(state: State) {
	const store = await openNodeSqliteStorage(join(state.directory, "nest.sqlite"));
	const { harness, parent } = await openAdmission([], store);
	try {
		return { parentId: parent.id, ...(await sourceBranch(parent)) };
	} finally {
		await harness.close(context);
	}
}

async function startWorker(state: State, mode: Mode) {
	const worker = await bootWorker(state, mode);
	assert.equal(worker.status, "ready");
	return worker;
}

async function bootWorker(state: State, mode: Mode) {
	const worker = fork(new URL("./fixtures/offline-daemon.ts", import.meta.url), [state.directory, mode], {
		stdio: ["ignore", "ignore", "inherit", "ipc"],
		execArgv: [],
	});
	const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((done) => {
		worker.once("close", (code, signal) => done({ code, signal }));
	});
	function stop(signal: NodeJS.Signals) {
		worker.kill(signal);
		return exited;
	}
	state.workers.push(async () => {
		await stop("SIGKILL");
	});
	async function waitFor(expected: string): Promise<void> {
		// All fixture barriers are armed before the action that can publish them.
		const message = await nextMessage();
		assert.equal(message, expected);
	}
	async function nextMessage(): Promise<string> {
		return Promise.race([
			once(worker, "message", { signal: state.signal }).then(([message]: Array<unknown>) => {
				assert.ok(typeof message === "string");
				return message;
			}),
			exited.then(({ code, signal }) => {
				throw new Error(`Fixture exited before publishing its barrier: ${code ?? signal}`);
			}),
		]);
	}
	const status = await nextMessage();
	assert.ok(status === "ready" || status === "writer-busy");
	return { status, waitFor, stop, release: () => worker.send("release") };
}

async function submit(state: State, chat = ""): Promise<number> {
	return readId(await exchange(state, "POST", `${chat}/input`, JSON.stringify(input)), 202);
}

function readId(response: SocketResponse, status: number): number {
	assert.equal(response.status, status, JSON.stringify(response.body));
	const { id } = objectBody(response.body);
	assert.ok(typeof id === "number");
	return id;
}

async function assertAnswered(state: State, id: number | string): Promise<void> {
	for (;;) {
		const response = await exchange(state, "GET", `/submissions/${id}`);
		assert.equal(response.status, 200);
		assert.ok(response.body && typeof response.body === "object" && "status" in response.body);
		if (response.body.status === "done") {
			return;
		}
		assert.notEqual(response.body.status, "unanswered", JSON.stringify(response.body));
		await delay(10, undefined, { signal: state.signal });
	}
}

async function assertResult(state: State): Promise<void> {
	const view = await exchange(state, "GET", "/view");
	assert.equal(view.status, 200);
	const transcript = JSON.stringify(view.body);
	assert.match(transcript, /Recorded once\./);
	assert.equal(await readFile(join(state.directory, "effects.log"), "utf8"), "recorded\n");
}

async function openProgress(state: State) {
	const client = request({ socketPath: state.socket, path: "/watch", signal: state.signal });
	const accepted = new Promise<IncomingMessage>((done, fail) => {
		client.once("response", done);
		client.once("error", fail);
	});
	client.end();
	const response = await accepted;
	assert.equal(response.statusCode, 200);
	assert.equal(response.headers["content-type"], "application/x-ndjson");
	const lines = createInterface({ input: response });
	const frames = lines[Symbol.asyncIterator]();
	return {
		async next() {
			const frame = await frames.next();
			return frame.done ? undefined : objectBody(JSON.parse(frame.value));
		},
		close() {
			lines.close();
			response.destroy();
		},
	};
}

function exchange(state: State, method: "POST" | "GET", path: string, body?: string) {
	return new Promise<SocketResponse>((done, fail) => {
		const client = request({
			socketPath: state.socket,
			method,
			path,
			signal: state.signal,
			headers: { Connection: "close" },
		});
		client.once("error", fail);
		const closed = once(client, "close");
		// The request's error listener rejects the exchange even if no response arrives.
		void closed.catch(fail);
		client.once("response", (response) => {
			let text = "";
			response.setEncoding("utf8");
			response.on("data", (chunk: string) => {
				text += chunk;
			});
			response.once("error", fail);
			response.once("end", () => {
				try {
					const result = { status: response.statusCode, body: JSON.parse(text) };
					void closed.then(() => done(result), fail);
				} catch (error) {
					fail(error);
				}
			});
		});
		client.end(body);
	});
}
