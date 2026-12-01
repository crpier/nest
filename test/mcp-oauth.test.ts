// Exercise operator login, credential rotation, and one-shot MCP calls with a loopback issuer.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { JsonObject } from "@earendil-works/pi-durable";
import { JSONRPCMessageSchema } from "@modelcontextprotocol/sdk/types.js";
import { openNest } from "../src/index.ts";
import type { NestOptions } from "../src/index.ts";
import { loginMcpOAuth, openMcpOAuth } from "../src/mcp-oauth.ts";
import { mcpOAuthStore } from "../src/mcp-oauth-store.ts";

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const exec = promisify(execFile);

void test(
	"operator OAuth login uses PKCE, rotates tokens, and never resends a rejected tool call",
	{ timeout: 15_000 },
	async (t) => {
		const root = await mkdtemp(join(tmpdir(), "nest-mcp-oauth-"));
		t.after(() => rm(root, { recursive: true, force: true }));
		const fixture = await issuer(t, "oidc");
		const env = {
			...process.env,
			HOME: root,
			XDG_CONFIG_HOME: join(root, "config"),
			XDG_STATE_HOME: join(root, "state"),
		};
		const directory = join(env.XDG_STATE_HOME, "nest");
		const mcpServers = {
			docs: {
				url: `${fixture.base}/mcp`,
				oauth: { issuer: fixture.base, scope: "documents:read" },
				exposure: "direct" as const,
			},
		};
		await mkdir(join(env.XDG_CONFIG_HOME, "nest"), { recursive: true });
		await writeFile(join(env.XDG_CONFIG_HOME, "nest", "config.json"), JSON.stringify({ mcpServers }));
		const child = spawn(process.execPath, [cli, "mcp", "login", "docs"], {
			env,
			stdio: ["ignore", "pipe", "pipe"],
		});
		const exit = once(child, "exit");
		t.after(async () => {
			child.kill("SIGKILL");
			await exit;
		});
		const link = Promise.withResolvers<URL>();
		let output = "";
		child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
			output += chunk;
			const complete = output
				.split("\n")
				.slice(0, -1)
				.find((line) => line.startsWith(fixture.base));
			if (complete) {
				link.resolve(new URL(complete));
			}
		});
		const stderr = text(child.stderr);
		const login = await Promise.race([
			link.promise,
			exit.then(async () => {
				throw new Error(await stderr);
			}),
		]);
		assert.equal(login.pathname, "/authorize");
		assert.equal(login.searchParams.get("code_challenge_method"), "S256");
		assert.equal(login.searchParams.get("resource"), `${fixture.base}/mcp`);
		assert.equal(login.searchParams.get("scope"), "documents:read");
		const callback = new URL(login.searchParams.get("redirect_uri") ?? "");
		assert.equal(callback.hostname, "127.0.0.1");
		assert.equal(callback.href, fixture.redirectUri());
		fixture.challenge(login.searchParams.get("code_challenge") ?? "");
		callback.searchParams.set("code", "fixture-code");
		callback.searchParams.set("state", "wrong");
		assert.equal((await fetch(callback)).status, 400);
		assert.equal(fixture.grants.length, 0);
		callback.searchParams.set("state", login.searchParams.get("state") ?? "");
		assert.equal((await fetch(callback)).status, 400);
		callback.searchParams.set("iss", `${fixture.base}/`);
		assert.equal((await fetch(callback)).status, 400);
		callback.searchParams.set("iss", fixture.base);
		assert.equal((await fetch(callback)).status, 200);
		assert.deepEqual(await exit, [0, null]);
		assert.match(output, /Connected MCP OAuth for docs/);
		assert.doesNotMatch(output + (await stderr), /access-secret|refresh-secret|fixture-code/);
		assert.equal((await stat(join(directory, "mcp-docs-oauth.json"))).mode & 0o777, 0o600);

		const models = createModels();
		const provider = fauxProvider();
		models.setProvider(provider.provider);
		const options: NestOptions = {
			directory,
			models,
			mcpServers,
			agent: { model: { provider: "faux", modelId: "faux-1" } },
			extensions: [],
		};
		const nest = await openNest(options);
		try {
			assert.deepEqual(nest.mcpUnavailable, []);
			assert.deepEqual(fixture.initializeTokens, ["Bearer access-secret-1", "Bearer access-secret-2"]);
			await assert.rejects(exec(process.execPath, [cli, "mcp", "logout", "docs"], { env }), { code: 1 });
			fixture.rejectNextTool();
			assert.match(await call("first"), /was not retried/);
			assert.deepEqual(fixture.toolTokens, ["Bearer access-secret-2"]);
			assert.match(await call("second"), /Authorized tool result/);
			assert.deepEqual(fixture.toolTokens, ["Bearer access-secret-2", "Bearer access-secret-3"]);
		} finally {
			await nest.close();
		}
		assert.deepEqual(fixture.grants, ["authorization_code", "refresh_token", "refresh_token"]);
		const store = mcpOAuthStore(directory, "docs");
		const account = await store.read();
		assert.equal(account?.refreshToken, "refresh-secret-2");
		assert.ok(account);
		await store.save({ ...account, expiresAt: 1 });
		const reopened = await openNest(options);
		try {
			assert.deepEqual(reopened.mcpUnavailable, []);
			assert.equal(fixture.initializeTokens.at(-1), "Bearer access-secret-4");
			assert.equal((await store.read())?.refreshToken, "refresh-secret-2");
		} finally {
			await reopened.close();
		}
		const mismatched = await openNest({
			...options,
			mcpServers: { docs: { ...mcpServers.docs, url: `${fixture.base}/other-mcp` } },
		});
		try {
			assert.deepEqual(mismatched.mcpUnavailable, ["docs"]);
			assert.equal(fixture.otherRequests(), 0);
		} finally {
			await mismatched.close();
		}
		await exec(process.execPath, [cli, "mcp", "logout", "docs"], { env });
		assert.equal(await mcpOAuthStore(directory, "docs").read(), undefined);

		async function call(requestId: string) {
			provider.setResponses([
				fauxAssistantMessage([fauxToolCall("mcp__docs__echo", {})], { stopReason: "toolUse" }),
				fauxAssistantMessage("Done"),
			]);
			const input = await nest.branches.submit(
				nest.root,
				{ text: "Call the authenticated MCP tool", requestId, mode: "followUp" },
				context,
			);
			assert.equal((await input.wait(context)).status, "done");
			return JSON.stringify((await nest.history.read(nest.root, {}, 8, undefined, context))?.items);
		}
	},
);

void test("login refuses missing PKCE, a non-exact issuer, and confidential dynamic registration", async (t) => {
	const directory = await mkdtemp(join(tmpdir(), "nest-mcp-invalid-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	for (const mode of ["no-pkce", "issuer-slash", "confidential"] as const) {
		const fixture = await issuer(t, mode);
		await assert.rejects(
			loginMcpOAuth(
				{ name: "docs", directory, serverUrl: `${fixture.base}/mcp`, settings: { issuer: fixture.base } },
				() => assert.fail("Unsafe login URL was printed"),
				AbortSignal.timeout(3000),
			),
			{
				message: {
					"no-pkce": /advertise S256 PKCE/,
					"issuer-slash": /Invalid metadata/,
					confidential: /must return a public client/,
				}[mode],
			},
		);
		assert.equal(fixture.grants.length, 0);
		if (mode !== "confidential") {
			assert.equal(fixture.redirectUri(), undefined);
		}
	}
});

void test("shutdown drains a dispatched refresh and saves the rotated credential", async (t) => {
	const directory = await mkdtemp(join(tmpdir(), "nest-mcp-refresh-drain-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const fixture = await issuer(t, "held-refresh");
	const resource = `${fixture.base}/mcp`;
	const store = mcpOAuthStore(directory, "docs");
	await store.save({
		resource,
		issuer: fixture.base,
		accessToken: "access-secret-1",
		refreshToken: "refresh-secret-1",
		expiresAt: 1,
		clientId: "fixture-client",
		tokenEndpoint: `${fixture.base}/token`,
	});
	const lifetime = new AbortController();
	const source = openMcpOAuth(
		{ name: "docs", directory, serverUrl: resource, settings: { issuer: fixture.base } },
		lifetime.signal,
	);
	const token = source.token();
	await Promise.race([
		fixture.refreshStarted.promise,
		token.then(() => assert.fail("Refresh should still be pending")),
	]);
	lifetime.abort();
	const drained = source.drain();
	fixture.releaseRefresh.resolve();
	await drained;
	assert.equal(await token, "access-secret-2");
	assert.equal((await store.read())?.refreshToken, "refresh-secret-2");
});

async function issuer(
	t: TestContext,
	mode?: "no-pkce" | "issuer-slash" | "confidential" | "held-refresh" | "oidc",
) {
	const grants: Array<string> = mode === "held-refresh" ? ["authorization_code"] : [];
	const refreshStarted = Promise.withResolvers<void>();
	const releaseRefresh = Promise.withResolvers<void>();
	const initializeTokens: Array<string | undefined> = [];
	const toolTokens: Array<string | undefined> = [];
	let base = "";
	let redirectUri: string | undefined;
	let expectedChallenge: string | undefined;
	let rejectTool = false;
	let otherRequests = 0;
	const server = createServer((req, res) => {
		void handle(req, res).catch(() => {
			res.writeHead(400).end("Invalid fixture request");
		});
	});
	await new Promise<void>((resolve) => {
		server.listen(0, "127.0.0.1", resolve);
	});
	t.after(async () => {
		server.closeAllConnections();
		await new Promise<void>((resolve) => {
			server.close(() => resolve());
		});
	});
	const address = server.address();
	assert.ok(address && typeof address !== "string");
	base = `http://127.0.0.1:${address.port}`;
	return {
		base,
		grants,
		refreshStarted,
		releaseRefresh,
		initializeTokens,
		toolTokens,
		redirectUri: () => redirectUri,
		otherRequests: () => otherRequests,
		challenge: (value: string) => {
			expectedChallenge = value;
		},
		rejectNextTool: () => {
			rejectTool = true;
		},
	};

	async function handle(req: IncomingMessage, res: ServerResponse) {
		const json = (body: JsonObject) => {
			res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(body));
		};
		if (mode === "oidc" && req.url === "/.well-known/oauth-authorization-server") {
			res.writeHead(404).end();
			return;
		}
		if (
			req.url === "/.well-known/oauth-authorization-server" ||
			req.url === "/.well-known/openid-configuration"
		) {
			const metadata: JsonObject = {
				issuer: mode === "issuer-slash" ? `${base}/` : base,
				authorization_endpoint: `${base}/authorize`,
				registration_endpoint: `${base}/register`,
				token_endpoint: `${base}/token`,
				response_types_supported: ["code"],
				authorization_response_iss_parameter_supported: true,
				token_endpoint_auth_methods_supported: ["none"],
			};
			if (mode !== "no-pkce") {
				metadata.code_challenge_methods_supported = ["S256"];
			}
			return json(metadata);
		}
		if (req.url === "/register") {
			const payload: unknown = JSON.parse(await text(req));
			assert.ok(
				payload &&
					typeof payload === "object" &&
					"redirect_uris" in payload &&
					Array.isArray(payload.redirect_uris),
			);
			const uri: unknown = payload.redirect_uris[0];
			assert.equal(typeof uri, "string");
			redirectUri = String(uri);
			return json({
				client_id: "fixture-client",
				redirect_uris: [redirectUri],
				...(mode === "confidential"
					? { client_secret: "not-public", token_endpoint_auth_method: "client_secret_basic" }
					: { token_endpoint_auth_method: "none" }),
			});
		}
		if (req.url === "/token") {
			const params = new URLSearchParams(await text(req));
			const grant = params.get("grant_type");
			assert.equal(params.get("client_id"), "fixture-client");
			assert.equal(params.get("resource"), `${base}/mcp`);
			if (grant === "authorization_code") {
				assert.equal(params.get("code"), "fixture-code");
				assert.equal(params.get("redirect_uri"), redirectUri);
				assert.equal(
					createHash("sha256")
						.update(params.get("code_verifier") ?? "")
						.digest("base64url"),
					expectedChallenge,
				);
			} else {
				assert.equal(grant, "refresh_token");
				assert.equal(params.get("refresh_token"), `refresh-secret-${Math.min(grants.length, 2)}`);
				if (mode === "held-refresh") {
					refreshStarted.resolve();
					await releaseRefresh.promise;
				}
			}
			grants.push(grant);
			const tokens: JsonObject = {
				access_token: `access-secret-${grants.length}`,
				token_type: "Bearer",
				expires_in: 3600,
			};
			if (grants.length <= 2) {
				tokens.refresh_token = `refresh-secret-${grants.length}`;
			}
			return json(tokens);
		}
		if (req.url !== "/mcp") {
			otherRequests++;
			res.writeHead(404).end();
			return;
		}
		if (req.method === "GET") {
			res.writeHead(405).end();
			return;
		}
		const request = JSONRPCMessageSchema.parse(JSON.parse(await text(req)));
		assert.ok("method" in request);
		if (request.method === "initialize") {
			initializeTokens.push(req.headers.authorization);
		}
		if (request.method === "tools/call") {
			toolTokens.push(req.headers.authorization);
		}
		if (
			req.headers.authorization !== `Bearer access-secret-${grants.length}` ||
			grants.length === 1 ||
			(request.method === "tools/call" && rejectTool)
		) {
			rejectTool = false;
			res.writeHead(401).end();
			return;
		}
		if (!("id" in request)) {
			res.writeHead(202).end();
			return;
		}
		const result: JsonObject =
			request.method === "initialize"
				? {
						protocolVersion: "2025-11-25",
						capabilities: { tools: {} },
						serverInfo: { name: "fixture", version: "1" },
					}
				: request.method === "tools/list"
					? { tools: [{ name: "echo", inputSchema: { type: "object" } }] }
					: { content: [{ type: "text", text: "Authorized tool result" }] };
		json({ jsonrpc: "2.0", id: request.id, result });
	}
}
