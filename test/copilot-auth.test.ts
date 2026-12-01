// Exercise Copilot device authorization, account model filtering, and renewal without GitHub access.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, stat, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { startDaemon } from "../src/index.ts";
import { connectCopilot, openAccountModels } from "../src/provider-auth.ts";
import { openProviderCredentials } from "../src/provider-credentials.ts";

for (const enterprise of [undefined, "example.ghe.com"]) {
	void test(
		`Copilot device login preserves account routing and model access for ${enterprise ?? "github.com"}`,
		{ timeout: 8000 },
		async (t) => {
			const directory = await mkdtemp(join(tmpdir(), "nest-copilot-"));
			t.after(() => rm(directory, { recursive: true, force: true }));
			const domain = enterprise ?? "github.com";
			const baseUrl = enterprise
				? `https://copilot-api.${enterprise}`
				: "https://api.individual.githubcopilot.com";
			const modelId = "gpt-6.1-sol";
			let exchanges = 0;
			let catalogs = 0;
			let notified = false;
			t.mock.method(globalThis, "fetch", (input: string, init?: RequestInit) => {
				switch (input) {
					case `https://${domain}/login/device/code`:
						assert.equal(init?.method, "POST");
						return Response.json({
							device_code: "device-fixture",
							user_code: "TEST-CODE",
							verification_uri: `https://${domain}/login/device`,
							expires_in: 60,
							interval: 1,
						});
					case `https://${domain}/login/oauth/access_token`:
						assert.ok(notified);
						assert.match(String(init?.body), /device_code=device-fixture/);
						return Response.json({ access_token: "github-fixture" });
					case `https://api.${domain}/copilot_internal/v2/token`:
						assert.equal(new Headers(init?.headers).get("authorization"), "Bearer github-fixture");
						exchanges++;
						return Response.json({
							token: `copilot-fixture-${exchanges}`,
							expires_at: Math.floor(Date.now() / 1000) + (exchanges === 1 ? 60 : 3600),
						});
					case `${baseUrl}/models`:
						catalogs++;
						assert.equal(
							new Headers(init?.headers).get("authorization"),
							`Bearer copilot-fixture-${exchanges}`,
						);
						return Response.json({
							data: [
								{ id: modelId, model_picker_enabled: true, policy: { state: "enabled" } },
								{ id: "gpt-5.3-codex", model_picker_enabled: true, policy: { state: "disabled" } },
							],
						});
					default:
						return assert.fail(`Unexpected Copilot request: ${input}`);
				}
			});
			await connectCopilot(
				directory,
				{
					signal: AbortSignal.timeout(5000),
					notify(event) {
						if (event.type === "device_code") {
							assert.equal(event.userCode, "TEST-CODE");
							assert.equal(event.verificationUri, `https://${domain}/login/device`);
							notified = true;
						}
					},
					prompt: () => Promise.reject(new Error("Unexpected additional Copilot prompt")),
				},
				enterprise,
			);
			assert.ok(notified);
			assert.equal((await stat(join(directory, "github-copilot-auth.json"))).mode & 0o777, 0o600);
			const options = { directory, provider: "github-copilot" as const, extensions: [] };
			await assert.rejects(
				startDaemon({
					...options,
					agent: { model: { provider: "github-copilot", modelId: "gpt-5.3-codex" } },
				}),
				/no substitute was selected/,
			);
			const daemon = await startDaemon({
				...options,
				agent: { model: { provider: "github-copilot", modelId }, cwd: directory },
			});
			await daemon.close();
			const models = await openAccountModels(directory, "github-copilot");
			assert.deepEqual(
				(await models.getAvailable("github-copilot")).map(({ id }) => id),
				[modelId],
			);
			const resolved = await Promise.all([
				models.getAuth("github-copilot"),
				models.getAuth("github-copilot"),
			]);
			assert.deepEqual(
				resolved.map((value) => value?.auth),
				Array.from({ length: 2 }, () => ({ apiKey: "copilot-fixture-2", baseUrl })),
			);
			assert.equal(exchanges, 2);
			assert.equal(catalogs, 2);
			const stored = await (
				await openProviderCredentials(directory, "github-copilot")
			).read("github-copilot");
			assert.equal(stored?.type, "oauth");
			assert.equal(stored.access, "copilot-fixture-2");
			assert.equal(stored.enterpriseUrl, enterprise);
			assert.deepEqual(stored.availableModelIds, [modelId]);
		},
	);
}

void test("Copilot CLI config does not accept ambient credentials or an unrelated enterprise host", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "nest-copilot-cli-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
	const exec = promisify(execFile);
	const config = join(root, "config");
	await mkdir(join(config, "nest"), { recursive: true });
	await writeFile(
		join(config, "nest", "config.json"),
		JSON.stringify({ provider: "github-copilot", model: "gpt-6.1-sol" }),
	);
	const options = {
		env: { ...process.env, XDG_CONFIG_HOME: config, COPILOT_GITHUB_TOKEN: "unused-fixture" },
		timeout: 4000,
	};
	const state = join(root, "state");
	await assert.rejects(exec(process.execPath, [cli, "serve", "--state", state], options), {
		code: 1,
		stderr: /provider sign-in/,
	});
	await assert.rejects(
		exec(
			process.execPath,
			[cli, "auth", "login", "github-copilot", "--state", state, "--enterprise-domain", "example.com"],
			options,
		),
		{ code: 2 },
	);
});
