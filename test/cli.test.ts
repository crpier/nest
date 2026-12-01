// Exercise foreground service startup and shutdown without contacting a provider.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { lstat, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));

void test("the operator CLI separates serving from sign-in and rejects unknown providers", async () => {
	const exec = promisify(execFile);
	const { stdout } = await exec(process.execPath, [cli, "--help"]);
	assert.match(stdout, /serve \[--state <dir>\] \[--provider <provider>\]/);
	assert.match(stdout, /auth login <provider>/);
	await assert.rejects(
		exec(process.execPath, [cli, "serve", "--state", "unused", "--provider", "unknown", "--model", "exact"]),
		{ code: 2 },
	);
	await assert.rejects(exec(process.execPath, [cli, "auth", "login", "chatgpt", "--state"]), { code: 2 });
});

void test(
	"serve uses XDG state and config, applies flags first, and closes its socket on SIGTERM",
	{ timeout: 7500 },
	async (t) => {
		const dir = await mkdtemp(join(await realpath(tmpdir()), "nest-cli-"));
		t.after(() => rm(dir, { recursive: true, force: true }));
		const config = join(dir, "config", "nest", "config.json");
		const state = join(dir, "state", "nest");
		const env = {
			...process.env,
			HOME: dir,
			XDG_STATE_HOME: join(dir, "state"),
			XDG_CONFIG_HOME: join(dir, "config"),
			XDG_DATA_HOME: join(dir, "data"),
		};
		await mkdir(join(dir, "config", "nest"), { recursive: true });
		await mkdir(state, { recursive: true, mode: 0o700 });
		await writeFile(config, JSON.stringify({ provider: "chatgpt", model: "gpt-6.1-sol", cwd: dir }));
		await writeFile(
			join(state, "chatgpt-auth.json"),
			JSON.stringify({
				device: "00000000-0000-4000-8000-000000000000",
				credential: {
					type: "oauth",
					access: "unused-fixture",
					refresh: "unused-fixture",
					expires: Date.now() + 60_000,
					clientId: "fixture",
					scopes: ["chatgpt.tokens.use.direct"],
				},
			}),
			{ mode: 0o600 },
		);
		const args = [cli, "serve"];
		const child = spawn(process.execPath, args, { env, stdio: ["ignore", "pipe", "pipe"] });
		const exited = once(child, "exit");
		t.after(async () => {
			child.kill("SIGKILL");
			await exited;
		});
		const socket = join(state, "nest.sock");
		child.stdout.setEncoding("utf8");
		let output = "";
		const ready = Promise.withResolvers<void>();
		child.stdout.on("data", (chunk: string) => {
			output += chunk;
			if (output.includes("\n")) {
				ready.resolve();
			}
		});
		await Promise.race([
			ready.promise,
			exited.then(() => {
				throw new Error("Daemon exited before readiness");
			}),
		]);
		assert.equal(output, `${socket}\n`);
		assert.ok((await lstat(socket)).isSocket());
		const exec = promisify(execFile);
		await assert.rejects(exec(process.execPath, args, { env }), { code: 1 });
		await assert.rejects(exec(process.execPath, [cli, "auth", "login", "chatgpt"], { env }), { code: 1 });
		child.kill("SIGTERM");
		assert.deepEqual(await exited, [0, null]);
		await assert.rejects(lstat(socket), { code: "ENOENT" });
		await assert.rejects(exec(process.execPath, [...args, "--model", "gpt-6.1-terra"], { env }), {
			code: 1,
			stderr: /root conversation already uses a different model/,
		});
		await writeFile(
			config,
			JSON.stringify({
				provider: "chatgpt",
				model: "gpt-6.1-sol",
				cacheWarming: { anthropic: { ttlSeconds: 300 } },
			}),
		);
		await assert.rejects(exec(process.execPath, args, { env }), { code: 2, stderr: /ChatGPT is excluded/ });
		await writeFile(
			config,
			JSON.stringify({
				provider: "chatgpt",
				model: "gpt-6.1-sol",
				cacheWarming: { openai: { ttlSeconds: 300 } },
			}),
		);
		await assert.rejects(exec(process.execPath, args, { env }), {
			code: 1,
			stderr: /Could not load Nest configuration/,
		});
		await writeFile(config, JSON.stringify({ model: "opaque-secret-marker", cwd: "relative" }));
		await assert.rejects(exec(process.execPath, args, { env }), {
			code: 1,
			stderr: /^Could not load Nest configuration[^\n]*\n$/,
		});
	},
);

void test("relative XDG homes fall back to HOME and an explicit state path takes precedence", async (t) => {
	const home = await mkdtemp(join(await realpath(tmpdir()), "nest-cli-home-"));
	t.after(() => rm(home, { recursive: true, force: true }));
	const exec = promisify(execFile);
	const env = {
		...process.env,
		HOME: home,
		XDG_STATE_HOME: "invalid-relative",
		XDG_CONFIG_HOME: "",
		XDG_DATA_HOME: "invalid-relative",
	};
	const args = [cli, "serve", "--provider", "chatgpt", "--model", "gpt-6.1-sol"];
	// Both starts lack credentials and must fail without making a provider request.
	await assert.rejects(exec(process.execPath, args, { env }), { code: 1 });
	assert.ok((await lstat(join(home, ".local", "state", "nest", "writer.sqlite"))).isFile());
	const override = join(home, "custom");
	await assert.rejects(exec(process.execPath, [...args, "--state", override], { env }), { code: 1 });
	assert.ok((await lstat(join(override, "writer.sqlite"))).isFile());
});
