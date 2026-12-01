// Run Nest in the foreground or perform a one-time provider sign-in.
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import type { AuthPrompt } from "@earendil-works/pi-ai";
import { claudeCommand } from "./claude-cli.ts";
import { readDaemonConfig } from "./daemon-config.ts";
import { connectChatGPT, startDaemon } from "./index.ts";
import { installationPaths } from "./installation-paths.ts";
import { loginMcpOAuth } from "./mcp-oauth.ts";
import { mcpOAuthStore } from "./mcp-oauth-store.ts";
import { connectAnthropic, connectCopilot } from "./provider-auth.ts";
import { copilotEnterpriseDomain } from "./provider-credentials.ts";
import { isSubscriptionProvider, modelProviderId, ProviderModelUnavailable } from "./provider-model.ts";
import type { SubscriptionProvider } from "./provider-model.ts";
import { claimInstallation } from "./writer-lock.ts";

const usage = `Usage:
  node src/cli.ts serve [--state <dir>] [--provider <provider>] [--model <id>] [--cwd <dir>]
  node src/cli.ts auth login <provider> [--state <dir>]
  node src/cli.ts auth login github-copilot [--state <dir>] [--enterprise-domain <host.ghe.com>]
  node src/cli.ts claude run <id> --cwd <checkout> --model <claude-model-id> [--state <dir>] < brief.txt
  node src/cli.ts claude status <id> [--state <dir>]
  node src/cli.ts mcp login <server> [--state <dir>]
  node src/cli.ts mcp logout <server> [--state <dir>]

Supported providers: chatgpt, anthropic, github-copilot. Select a provider and model in flags or config.json.
`;

await main(process.argv.slice(2));

async function main(args: Array<string>): Promise<void> {
	if (args.length === 1 && args[0] === "--help") {
		process.stdout.write(usage);
		return;
	}
	const [command, ...rest] = args;
	if (command === "claude") {
		if (await claudeCommand(rest)) {
			return;
		}
	} else if (command === "serve") {
		const options = parseServe(rest);
		if (options) {
			await serveConfigured(options);
			return;
		}
	} else if (command === "mcp" && (rest[0] === "login" || rest[0] === "logout") && rest[1]) {
		const values = parseLogin(rest.slice(2));
		if (values && values["enterprise-domain"] === undefined) {
			await manageMcpAccount(rest[0], rest[1], values.state);
			return;
		}
	} else if (command === "auth" && rest[0] === "login" && isSubscriptionProvider(rest[1])) {
		const values = parseLogin(rest.slice(2));
		const domain = values?.["enterprise-domain"];
		if (
			values &&
			(domain === undefined || (rest[1] === "github-copilot" && copilotEnterpriseDomain.test(domain)))
		) {
			await loginProvider(rest[1], installationPaths(values.state).state, domain);
			return;
		}
	}
	process.stderr.write(usage);
	process.exitCode = 2;
}

function parseServe(args: Array<string>) {
	try {
		const { values } = parseArgs({
			args,
			options: {
				state: { type: "string" },
				provider: { type: "string" },
				model: { type: "string" },
				cwd: { type: "string" },
			},
		});
		if (
			Object.values(values).some((value) => !value.trim()) ||
			(values.provider !== undefined && !isSubscriptionProvider(values.provider))
		) {
			return undefined;
		}
		return values;
	} catch {
		// Do not echo unknown arguments, which could include credentials.
	}
}

function parseLogin(args: Array<string>) {
	try {
		const { values } = parseArgs({
			args,
			options: { state: { type: "string" }, "enterprise-domain": { type: "string" } },
		});
		return values.state === undefined || values.state.trim() ? values : undefined;
	} catch {
		return undefined;
	}
}

async function serveConfigured(flags: NonNullable<ReturnType<typeof parseServe>>): Promise<void> {
	const paths = installationPaths(flags.state);
	let defaults: Awaited<ReturnType<typeof readDaemonConfig>>;
	try {
		defaults = await readDaemonConfig(paths.config);
	} catch {
		process.stderr.write(
			"Could not load Nest configuration; check the XDG config directory and config.json.\n",
		);
		process.exitCode = 1;
		return;
	}
	const provider = flags.provider ?? defaults.provider;
	const model = flags.model ?? defaults.model;
	if (!isSubscriptionProvider(provider) || model === undefined) {
		process.stderr.write("Select a supported provider and an exact model in the flags or config.json.\n");
		process.exitCode = 2;
		return;
	}
	if (defaults.cacheWarming?.anthropic || defaults.cacheWarming?.["github-copilot"]) {
		process.stderr.write(
			"Cache warming requires an embedded Anthropic API-key or GitHub Copilot provider; ChatGPT is excluded, as is Anthropic OAuth.\n",
		);
		process.exitCode = 2;
		return;
	}
	await serve({
		directory: paths.state,
		dataDirectory: paths.data,
		provider,
		agent: {
			model: { provider: modelProviderId(provider), modelId: model },
			cwd: resolve(flags.cwd ?? defaults.cwd ?? process.cwd()),
		},
		extensions: [],
		mcpServers: defaults.mcpServers,
		claudeCodeModel: defaults.claudeCodeModel,
	});
}

async function serve(options: Parameters<typeof startDaemon>[0]): Promise<void> {
	const stopping = Promise.withResolvers<void>();
	// Register before startup so a supervisor can request a clean stop while the backend opens.
	const stop = () => stopping.resolve();
	process.once("SIGINT", stop);
	process.once("SIGTERM", stop);
	try {
		const daemon = await startDaemon(options);
		for (const name of daemon.mcpUnavailable) {
			const signIn = options.mcpServers?.[name];
			const hint =
				signIn && "oauth" in signIn && signIn.oauth
					? " If sign-in is required, stop Nest and run mcp login for this server."
					: "";
			process.stderr.write(
				`MCP server ${name} did not connect or expose its configured tools.${hint} Restart Nest to rediscover it.\n`,
			);
		}
		process.stdout.write(`${daemon.socket}\n`);
		await stopping.promise;
		await daemon.close().catch(() => {
			process.stderr.write("Nest could not close cleanly.\n");
			process.exitCode = 1;
		});
	} catch (error) {
		// Only this known model-selection error is safe to print verbatim.
		// oxlint-disable-next-line @nkzw/no-instanceof
		if (error instanceof ProviderModelUnavailable) {
			process.stderr.write(`${error.message}\n`);
		} else {
			process.stderr.write(
				"Nest did not start. Check the private state directory, provider sign-in, and whether a writer is already running.\n",
			);
		}
		process.exitCode = 1;
	} finally {
		process.off("SIGINT", stop);
		process.off("SIGTERM", stop);
	}
}

async function manageMcpAccount(action: "login" | "logout", name: string, state: string | undefined) {
	const paths = installationPaths(state);
	const interrupted = new AbortController();
	const stop = () => interrupted.abort();
	process.once("SIGINT", stop);
	process.once("SIGTERM", stop);
	try {
		const servers = (await readDaemonConfig(paths.config)).mcpServers;
		const server = servers && Object.hasOwn(servers, name) ? servers[name] : undefined;
		if (!server || !("url" in server) || !server.oauth) {
			process.stderr.write("Select an HTTP MCP server configured with OAuth in Nest's config.json.\n");
			process.exitCode = 2;
			return;
		}
		const { directory, writer } = await claimInstallation(paths.state);
		try {
			if (action === "logout") {
				await mcpOAuthStore(directory, name).forget();
				process.stdout.write(`Removed Nest's local MCP credentials for ${name}.\n`);
			} else {
				await loginMcpOAuth(
					{ name, directory, serverUrl: server.url, settings: server.oauth },
					(url) => {
						process.stdout.write(`Open this URL in a browser on this machine:\n${url.href}\n`);
					},
					AbortSignal.any([interrupted.signal, AbortSignal.timeout(5 * 60 * 1000)]),
				);
				process.stdout.write(`Connected MCP OAuth for ${name}.\n`);
			}
		} finally {
			writer.close();
		}
	} catch {
		process.stderr.write(
			"Could not update Nest's MCP credentials. Stop the writer and check the server's OAuth settings.\n",
		);
		process.exitCode = 1;
	} finally {
		process.off("SIGINT", stop);
		process.off("SIGTERM", stop);
	}
}

async function loginProvider(
	provider: SubscriptionProvider,
	directory: string,
	domain: string | undefined,
): Promise<void> {
	const name = { chatgpt: "ChatGPT", anthropic: "Anthropic", "github-copilot": "GitHub Copilot" }[provider];
	const connect = { chatgpt: connectChatGPT, anthropic: connectAnthropic, "github-copilot": connectCopilot }[
		provider
	];
	const hint = {
		chatgpt: "loopback port 1455 is free",
		anthropic: "the browser can reach this machine’s loopback callback",
		"github-copilot": "the selected GitHub account has Copilot access",
	}[provider];
	try {
		await connect(
			directory,
			{
				signal: AbortSignal.timeout(5 * 60 * 1000),
				prompt: waitForCallback,
				notify(event) {
					if (event.type === "auth_url") {
						process.stdout.write(`Open this URL in your browser to connect Nest:\n${event.url}\n`);
					} else if (event.type === "device_code") {
						process.stdout.write(
							`Open ${event.verificationUri} and enter ${event.userCode}.\nCompleting sign-in may enable eligible Copilot models for your account.\n`,
						);
					}
				},
			},
			domain,
		);
		process.stdout.write(`${name} subscription connected to Nest.\n`);
	} catch {
		process.stderr.write(
			`Could not connect ${name}. Stop any Nest writer for this directory and check that ${hint} before retrying.\n`,
		);
		process.exitCode = 1;
	}
}

function waitForCallback(prompt: AuthPrompt): Promise<string> {
	const { signal } = prompt;
	if (prompt.type !== "manual_code" || !signal || signal.aborted) {
		return Promise.reject(new Error("Nest sign-in requires the browser's loopback callback"));
	}
	return new Promise((_resolve, reject) => {
		signal.addEventListener("abort", () => reject(new Error("Browser sign-in ended")), { once: true });
	});
}
