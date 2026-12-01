// Verify an embedded caller and the socket adapter share one exclusive installation.
import assert from "node:assert/strict";
import { lstat, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { openNest, startDaemon } from "../src/index.ts";

void test(
	"embedded Nest opens no socket and the daemon can reopen its history",
	{ timeout: 10_000 },
	async (t) => {
		const directory = await mkdtemp(join(tmpdir(), "nest-embedded-"));
		const models = createModels();
		const provider = fauxProvider();
		models.setProvider(provider.provider);
		const options = {
			directory,
			models,
			agent: { model: { provider: "faux", modelId: "faux-1" } },
			extensions: [],
		};
		let close: (() => Promise<void>) | undefined;
		t.after(async () => {
			try {
				await close?.();
			} finally {
				await rm(directory, { recursive: true, force: true });
			}
		});
		const nest = await openNest(options);
		close = nest.close;
		assert.equal("harness" in nest, false);
		await assert.rejects(lstat(join(directory, "nest.sock")), { code: "ENOENT" });
		await assert.rejects(openNest(options), { code: "EADDRINUSE" });
		await assert.rejects(startDaemon(options), { code: "EADDRINUSE" });
		provider.setResponses([fauxAssistantMessage("Saved by the embedded writer.")]);
		const input = await nest.branches.submit(
			nest.root,
			{ text: "Record the result", requestId: "save", mode: "followUp" },
			context,
		);
		assert.equal((await input.wait(context)).status, "done");
		await nest.close();
		await nest.close();

		const daemon = await startDaemon(options);
		close = daemon.close;
		assert.equal(daemon.root, nest.root);
		assert.ok((await lstat(daemon.socket)).isSocket());
		await assert.rejects(openNest(options), { code: "EADDRINUSE" });
		const history = await daemon.history.read(daemon.root, {}, 10, undefined, context);
		assert.match(JSON.stringify(history?.items), /Saved by the embedded writer/);
		assert.equal(provider.state.callCount, 1);
	},
);
