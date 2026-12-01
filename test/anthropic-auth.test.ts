// Exercise Pi AI's browser callback and renewal with fake exchange responses only.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { connectAnthropic, openAccountModels } from "../src/provider-auth.ts";
import { openProviderCredentials } from "../src/provider-credentials.ts";
import { startDaemon } from "../src/index.ts";

void test(
	"the Anthropic browser login stores and refreshes its own subscription under the writer lease",
	{ timeout: 10_000 },
	async (t) => {
		const root = await mkdtemp(join(tmpdir(), "nest-anthropic-"));
		t.after(() => rm(root, { recursive: true, force: true }));
		const directory = join(root, "state");
		await mkdir(directory, { mode: 0o700 });
		const originalFetch = globalThis.fetch;
		const grants: Array<string> = [];
		t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
			assert.equal(url, "https://platform.claude.com/v1/oauth/token");
			const body = JSON.parse(String(init?.body));
			assert.equal(init?.method, "POST");
			if (body.grant_type === "authorization_code") {
				assert.equal(body.code, "fixture-code");
				assert.ok(body.code_verifier);
			} else {
				assert.equal(body.grant_type, "refresh_token");
				assert.equal(body.refresh_token, "fixture-refresh-1");
			}
			grants.push(body.grant_type);
			return Response.json({
				access_token: `sk-ant-oat-fixture-${grants.length}`,
				refresh_token: `fixture-refresh-${grants.length}`,
				expires_in: grants.length === 1 ? 60 : 3600,
			});
		});
		const signal = AbortSignal.timeout(5000);
		const link = Promise.withResolvers<URL>();
		const login = connectAnthropic(directory, {
			signal,
			notify(event) {
				if (event.type === "auth_url") {
					link.resolve(new URL(event.url));
				}
			},
			prompt(prompt) {
				assert.equal(prompt.type, "manual_code");
				return new Promise((_resolve, reject) => {
					prompt.signal?.addEventListener("abort", () => reject(new Error("Callback won")), { once: true });
				});
			},
		});
		const url = await Promise.race([
			link.promise,
			login.then(() => assert.fail("Login completed without a callback")),
		]);
		assert.equal(url.origin, "https://claude.ai");
		assert.equal(url.searchParams.get("code_challenge_method"), "S256");
		const redirect = new URL(url.searchParams.get("redirect_uri") ?? "");
		assert.equal(redirect.hostname, "localhost");
		redirect.hostname = "127.0.0.1";
		redirect.searchParams.set("state", url.searchParams.get("state") ?? "");
		redirect.searchParams.set("code", "fixture-code");
		assert.equal((await originalFetch(redirect, { signal })).status, 200);
		await login;
		assert.equal((await stat(join(directory, "anthropic-auth.json"))).mode & 0o777, 0o600);
		const models = await openAccountModels(directory, "anthropic");
		const model = models.getModel("anthropic", "claude-sonnet-4-6");
		assert.ok(model);
		assert.equal(model.baseUrl, "https://api.anthropic.com");
		const auth = await Promise.all([models.getAuth("anthropic"), models.getAuth("anthropic")]);
		assert.deepEqual(
			auth.map((result) => result?.auth.apiKey),
			["sk-ant-oat-fixture-2", "sk-ant-oat-fixture-2"],
		);
		let requests = 0;
		const result = await models
			.streamSimple(
				model,
				{
					messages: [{ role: "user", content: "Offline fixture", timestamp: 1 }],
				},
				{
					fetch: async (url, init) => {
						requests++;
						assert.equal(String(url), "https://api.anthropic.com/v1/messages?beta=true");
						const headers = new Headers(init?.headers);
						assert.equal(headers.get("authorization"), "Bearer sk-ant-oat-fixture-2");
						assert.equal(headers.get("x-api-key"), null);
						const events = [
							{
								type: "message_start",
								message: { id: "fixture", model: model.id, usage: { input_tokens: 1, output_tokens: 0 } },
							},
							{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 0 } },
							{ type: "message_stop" },
						];
						return new Response(
							events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
							{ headers: { "content-type": "text/event-stream" } },
						);
					},
				},
			)
			.result();
		assert.equal(requests, 1);
		assert.equal(result.stopReason, "stop");
		assert.deepEqual(grants, ["authorization_code", "refresh_token"]);
		assert.equal(
			(await (await openProviderCredentials(directory, "anthropic")).read("anthropic"))?.type,
			"oauth",
		);
		const options = { directory, provider: "anthropic" as const, extensions: [] };
		await assert.rejects(
			startDaemon({ ...options, agent: { model: { provider: "anthropic", modelId: "not-in-catalog" } } }),
			/no substitute was selected/,
		);
		const daemon = await startDaemon({
			...options,
			agent: { model: { provider: "anthropic", modelId: "claude-sonnet-4-6" }, cwd: root },
		});
		try {
			await assert.rejects(
				connectAnthropic(directory, {
					notify: () => assert.fail("Started a second sign-in"),
					prompt: () => Promise.reject(new Error("Unexpected prompt")),
				}),
			);
		} finally {
			await daemon.close();
		}
	},
);

void test("the standalone Anthropic route refuses startup without its login, even with an ambient API key", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "nest-anthropic-cli-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
	const exec = promisify(execFile);
	const config = join(root, "config");
	const env = { ...process.env, ANTHROPIC_API_KEY: "unused-fixture", XDG_CONFIG_HOME: config };
	await assert.rejects(
		exec(
			process.execPath,
			[
				cli,
				"serve",
				"--state",
				join(root, "state"),
				"--provider",
				"anthropic",
				"--model",
				"claude-sonnet-4-6",
			],
			{ env, timeout: 4000 },
		),
		{ code: 1, stderr: /provider sign-in/ },
	);
});
