// Exercise the actual Pi AI OAuth adapter with offline token responses and a disposable Nest installation.
import assert from "node:assert/strict";
import { chmod, lstat, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { connectChatGPT, openNest } from "../src/index.ts";
import { openChatGPTModels } from "../src/chatgpt-auth.ts";
import { claimInstallation } from "../src/writer-lock.ts";

void test(
	"Nest logs in separately, refreshes once for concurrent calls, and reopens the rotated credential",
	{ timeout: 5000 },
	async (t) => {
		const directory = await mkdtemp(join(tmpdir(), "nest-chatgpt-"));
		t.after(() => rm(directory, { recursive: true, force: true }));
		let exchanges = 0;
		let refreshes = 0;
		let catalogCalls = 0;
		let catalog: "available" | "offline" | "invalid" | "withdrawn" = "available";
		const exact = "gpt-6.2-sol";
		const refreshStarted = Promise.withResolvers<void>();
		const releaseRefresh = Promise.withResolvers<void>();
		t.after(() => releaseRefresh.resolve());
		t.mock.method(globalThis, "fetch", async (url: string, options: RequestInit) => {
			if (url === "https://pi.dev/api/models/providers/openai") {
				catalogCalls++;
				assert.equal(options.credentials, "omit");
				assert.equal(options.redirect, "error");
				assert.equal(options.headers, undefined);
				if (catalog === "offline") {
					return new Response(null, { status: 503 });
				}
				if (catalog === "withdrawn") {
					return Response.json({});
				}
				return Response.json({
					[exact]: {
						id: exact,
						provider: "openai",
						api: "openai-responses",
						name: "GPT-6.2 Sol",
						type: "chat",
						baseUrl: catalog === "invalid" ? "https://untrusted.invalid" : "https://api.openai.com/v1",
						contextWindow: 272_000,
						maxTokens: 128_000,
						input: ["text", "image"],
						reasoning: true,
						cost: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
						headers: { Authorization: "ignored remote header" },
					},
				});
			}
			assert.equal(url, "https://auth.openai.com/api/accounts/oauth/token");
			const body = new URLSearchParams(String(options.body));
			assert.equal(body.get("client_id"), "fixture-client");
			const scope = "openid offline_access chatgpt.tokens.use.direct";
			if (body.get("grant_type") === "authorization_code") {
				exchanges++;
				assert.equal(body.get("code"), "fixture-code");
				return Response.json({
					access_token: "old-access",
					refresh_token: "old-refresh",
					id_token: "fixture-id",
					expires_in: 180,
					scope,
				});
			}
			assert.equal(body.get("grant_type"), "refresh_token");
			assert.equal(body.get("refresh_token"), "old-refresh");
			refreshes++;
			if (refreshes === 1) {
				return new Response("PRIVATE_FIXTURE_TOKEN_ERROR", { status: 400 });
			}
			refreshStarted.resolve();
			await releaseRefresh.promise;
			return Response.json({
				access_token: "new-access",
				refresh_token: "new-refresh",
				expires_in: 3600,
				scope,
			});
		});
		let redirect: URL | undefined;
		await connectChatGPT(directory, {
			notify(event) {
				if (event.type === "auth_url") {
					const url = new URL(event.url);
					assert.equal(url.hostname, "auth.openai.com");
					assert.equal(url.searchParams.get("agent_name_hint"), "Nest");
					assert.match(url.searchParams.get("ext_agent_host_id") ?? "", /^urn:uuid:/);
					redirect = new URL("http://127.0.0.1:1455/auth/callback");
					redirect.searchParams.set("state", url.searchParams.get("state") ?? "");
					redirect.searchParams.set("client_id", "fixture-client");
					redirect.searchParams.set("code", "fixture-code");
				}
			},
			async prompt(event) {
				assert.equal(event.type, "manual_code");
				assert.ok(redirect);
				return redirect.toString();
			},
		});
		assert.equal(exchanges, 1);
		const path = join(directory, "chatgpt-auth.json");
		assert.equal((await lstat(path)).mode & 0o777, 0o600);

		const { writer } = await claimInstallation(directory);
		try {
			const models = await openChatGPTModels(directory);
			assert.equal((await models.checkAuth("openai"))?.type, "oauth");
			assert.equal(refreshes, 0);
			await assert.rejects(models.getAuth("openai"), {
				message: /^(?![\s\S]*PRIVATE_FIXTURE_TOKEN_ERROR)[\s\S]*refresh failed/i,
			});
			const calls = [models.getAuth("openai"), models.getAuth("openai")];
			await refreshStarted.promise;
			releaseRefresh.resolve();
			assert.equal(
				(await Promise.all(calls)).every((result) => result?.auth.apiKey === "new-access"),
				true,
			);
			assert.equal(refreshes, 2);
			const reopened = await openChatGPTModels(directory);
			assert.equal((await reopened.getAuth("openai"))?.auth.apiKey, "new-access");
			assert.equal(refreshes, 2);
		} finally {
			writer.close();
		}
		const nest = await openNest({
			directory,
			provider: "chatgpt",
			agent: { model: { provider: "openai", modelId: "gpt-6.1-sol" } },
			extensions: [],
		});
		await nest.close();
		assert.equal(catalogCalls, 0, "built-in model works without fetching Pi's catalog");
		const catalogLease = await claimInstallation(directory);
		try {
			const imported = (await openChatGPTModels(directory, exact)).getModel("openai", exact);
			assert.equal(imported?.contextWindow, 272_000);
			assert.equal(imported.baseUrl, "https://api.openai.com/v1");
			assert.equal(imported.headers, undefined);
			catalog = "invalid";
			assert.deepEqual((await openChatGPTModels(directory, exact)).getModel("openai", exact), imported);
			catalog = "offline";
			assert.deepEqual((await openChatGPTModels(directory, exact)).getModel("openai", exact), imported);
			assert.deepEqual((await openChatGPTModels(directory)).getModel("openai", exact), imported);
			catalog = "withdrawn";
			await assert.rejects(openChatGPTModels(directory, exact), /no substitute/);
			catalog = "offline";
			await assert.rejects(openChatGPTModels(directory, exact), /no substitute/);
		} finally {
			catalogLease.writer.close();
		}
		catalog = "available";
		await assert.rejects(
			openNest({
				directory,
				provider: "chatgpt",
				agent: { model: { provider: "openai", modelId: exact } },
				extensions: [],
			}),
			/root conversation already uses a different model/,
		);
		const originalSelection = {
			directory,
			provider: "chatgpt" as const,
			agent: { model: { provider: "openai", modelId: "gpt-6.1-sol" } },
			extensions: [],
		};
		const switched = await openNest(originalSelection);
		const model = { provider: "openai", modelId: exact };
		const command = { kind: "switch-model", id: "root-switch", model } as const;
		try {
			assert.equal((await switched.branches.queueCommand(switched.root, command, context))?.status, "queued");
			let result;
			for (let attempt = 0; attempt < 100; attempt++) {
				result = await switched.branches.commandStatus(switched.root, command.kind, command.id, context);
				if (result?.status === "applied") {
					break;
				}
				await delay(5);
			}
			assert.deepEqual(result, { status: "applied", model });
		} finally {
			await switched.close();
		}
		const restored = await openNest(originalSelection);
		try {
			assert.deepEqual(await restored.branches.queueCommand(restored.root, command, context), {
				status: "applied",
				model,
			});
		} finally {
			await restored.close();
		}
		// Reuse only the fixture credential, not the existing conversation database.
		const fresh = await mkdtemp(join(tmpdir(), "nest-chatgpt-catalog-"));
		t.after(() => rm(fresh, { recursive: true, force: true }));
		await writeFile(join(fresh, "chatgpt-auth.json"), await readFile(join(directory, "chatgpt-auth.json")), {
			mode: 0o600,
		});
		const selection = {
			directory: fresh,
			provider: "chatgpt" as const,
			agent: { model: { provider: "openai", modelId: exact } },
			extensions: [],
		};
		await (await openNest(selection)).close();
		catalog = "offline";
		await (await openNest(selection)).close();
		await assert.rejects(
			openNest({
				directory,
				provider: "chatgpt",
				agent: { model: { provider: "openai", modelId: "not-a-listed-model" } },
				extensions: [],
			}),
			/no substitute/,
		);
	},
);

void test("unconnected or unsafe storage fails closed without falling back to an API key", async (t) => {
	const directory = await mkdtemp(join(tmpdir(), "nest-chatgpt-private-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const oldKey = process.env.OPENAI_API_KEY;
	process.env.OPENAI_API_KEY = "ignored-fixture-key";
	t.after(() => {
		if (oldKey === undefined) {
			delete process.env.OPENAI_API_KEY;
		} else {
			process.env.OPENAI_API_KEY = oldKey;
		}
	});
	const options = { directory, provider: "chatgpt" as const, agent: {}, extensions: [] };
	await assert.rejects(openNest(options), /no ChatGPT subscription login/);
	const privateFile = join(directory, "chatgpt-auth.json");
	await writeFile(privateFile, "{}", { mode: 0o600 });
	await chmod(privateFile, 0o644);
	await assert.rejects(openNest(options), /must be private/);
	await rm(privateFile);
	await symlink(join(directory, "writer.sqlite"), privateFile);
	await assert.rejects(openNest(options), /Cannot open Nest's ChatGPT credential file/);
});
