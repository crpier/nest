// Discover operator-configured MCP tools and bind them to the Nest installation lifecycle.
import { AsyncLocalStorage } from "node:async_hooks";
import { addAbortListener } from "node:events";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { copyJson } from "@earendil-works/chord/json";
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import type { JsonObject, ToolRegistration } from "@earendil-works/pi-durable";
import { createToolSearchTool } from "@earendil-works/pi-durable/tool-search";
import { arr, bool, lit, map, obj, opt, str, unknown, unsafe } from "@earendil-works/pi-schema";
import { openMcpCodemode } from "./mcp-codemode.ts";
import { validateMcpServers } from "./mcp-config.ts";
import type { McpServers } from "./mcp-config.ts";
import { mcpHttpTransport } from "./mcp-http.ts";
import { openMcpOAuth } from "./mcp-oauth.ts";

const discoveryTimeout = 5000;
const maxTools = 64;
const outputBytes = 32_768;
const mcpResultSchema = obj({
	content: arr(obj({ type: lit("text"), text: str() })),
	isError: bool(),
	truncated: bool(),
	structuredContentOmitted: bool(),
	structuredContent: opt(map(unknown())),
});

/** Start configured servers, discover tools once, and return an installation-owned extension. */
export async function openMcp(config: McpServers, directory: string) {
	const servers = Object.entries(validateMcpServers(config)).filter(([, server]) => server.enabled !== false);
	const connections = servers.map(([name, server]) => ({
		name,
		description: server.description,
		...connectServer(name, server, directory),
	}));
	const results = await Promise.all(
		connections.map(async (connection) => {
			try {
				const tools = await connection.discover();
				const name = `mcp__${connection.name.replaceAll("-", "_")}`;
				return { tools, namespace: { name, prefix: `${name}__`, description: connection.description } };
			} catch {
				await connection.close();
				return { unavailable: connection.name };
			}
		}),
	);
	const tools = results.flatMap((result) => result.tools ?? []);
	const namespaces = results.flatMap((result) => result.namespace ?? []);
	const codemode = tools.length
		? openMcpCodemode(namespaces, new Set(tools.map(({ name }) => name)))
		: undefined;
	return {
		extension: defineExtension({
			name: "nest.mcp",
			tools: [
				...tools,
				...(codemode ? [codemode.tool] : []),
				...(tools.some((tool) => tool.deferred)
					? [
							{
								...createToolSearchTool(),
								description:
									"Search deferred tools and load matching schemas for the next model call. MCP tools configured for code mode only are not indexed here; use the codemode script's searchTools to find them.",
							},
						]
					: []),
			],
			sections: codemode ? [codemode.section] : [],
		}),
		unavailable: results.flatMap((result) => result.unavailable ?? []),
		async close() {
			await Promise.all([codemode?.close(), ...connections.map((connection) => connection.close())]);
		},
	};
}

function connectServer(name: string, server: McpServers[string], directory: string) {
	let connection: Promise<Client> | undefined;
	let active: Client | undefined;
	const lifetime = new AbortController();
	const oauth =
		"url" in server &&
		server.oauth &&
		openMcpOAuth({ name, directory, serverUrl: server.url, settings: server.oauth }, lifetime.signal);
	const requestScope = new AsyncLocalStorage<AbortSignal>();
	const callTimeout = (server.timeout ?? 60) * 1000;

	function connect(
		signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(discoveryTimeout)]),
	): Promise<Client> {
		if (connection) {
			return connection;
		}
		lifetime.signal.throwIfAborted();
		const client = new Client({ name: "nest", version: "1" });
		active = client;
		client.onclose = () => {
			if (active === client) {
				connection = undefined;
				active = undefined;
			}
		};
		connection = Promise.resolve()
			.then(() =>
				requestScope.run(signal, async () => {
					signal.throwIfAborted();
					const transport =
						"url" in server
							? mcpHttpTransport(
									new URL(server.url),
									oauth || { token: () => bearerToken(name, server.bearerTokenEnv) },
									() => requestScope.getStore(),
								)
							: stdioTransport(server, directory);
					// The SDK sends initialized separately; the outer deadline closes both requests without cancelling a completed initialize.
					await untilAborted(signal, () => client.connect(transport, { timeout: discoveryTimeout }));
					return client;
				}),
			)
			.catch(async () => {
				await client.close().catch(() => undefined);
				if (active === client) {
					active = undefined;
					connection = undefined;
				}
				throw new Error(`Could not connect to Nest MCP server ${name}`);
			});
		return connection;
	}

	async function protocolRequest<T>(signal: AbortSignal, run: (protocolSignal: AbortSignal) => Promise<T>) {
		signal.throwIfAborted();
		const protocol = new AbortController();
		const body = new AbortController();
		const listener = addAbortListener(signal, () => protocol.abort());
		try {
			return await requestScope.run(AbortSignal.any([signal, body.signal]), () => run(protocol.signal));
		} finally {
			// The SDK retains its abort listener after completion. Stop relaying the deadline before closing the body.
			listener[Symbol.dispose]();
			body.abort();
		}
	}

	return {
		async close() {
			lifetime.abort();
			await active?.close().catch(() => undefined);
			if (oauth) {
				await oauth.drain();
			}
		},
		async discover(): Promise<Array<ToolRegistration>> {
			try {
				const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(discoveryTimeout)]);
				const client = await connect(signal);
				const requested = server.tools && new Set(server.tools);
				const seen = new Set<string>();
				const publicNames = new Set<string>();
				const tools: Array<ToolRegistration> = [];
				let cursor: string | undefined;
				for (let page = 0; page < 8; page++) {
					const result = await protocolRequest(signal, (signal) =>
						client.listTools({ cursor }, { signal, timeout: discoveryTimeout }),
					);
					for (const tool of result.tools) {
						if (requested && !requested.has(tool.name)) {
							continue;
						}
						const publicName = `mcp__${name.replaceAll("-", "_")}__${tool.name.replaceAll("-", "_")}`;
						if (
							tools.length >= maxTools ||
							publicNames.has(publicName) ||
							!/^[A-Za-z0-9_-]{1,46}$/.test(tool.name)
						) {
							throw new Error("Unsupported MCP tool catalog");
						}
						seen.add(tool.name);
						publicNames.add(publicName);
						const exposure =
							(Object.hasOwn(server.toolExposure ?? {}, tool.name)
								? server.toolExposure?.[tool.name]
								: server.exposure) ?? "codemode";
						tools.push(
							defineTool({
								name: publicName,
								description: tool.description?.slice(0, 2000) ?? `Call ${tool.name} on ${name}`,
								// The SDK requires a top-level object schema; Durable validates the JSON arguments.
								parameters: unsafe<JsonObject>(tool.inputSchema),
								callers: exposure === "codemode" ? ["tools"] : ["model", "tools"],
								deferred: exposure === "deferred" ? true : undefined,
								replay: "unsafe",
								outputLimits: { maxBytes: outputBytes, retain: "head" },
								structuredOutputSchema: mcpResultSchema,
								async execute(args, api, context) {
									const signals = [lifetime.signal, AbortSignal.timeout(callTimeout)];
									if (context.abortSignal) {
										signals.push(context.abortSignal);
									}
									const signal = AbortSignal.any(signals);
									let live: Client | undefined;
									try {
										signal.throwIfAborted();
										const client = await untilAborted(signal, () => connect());
										live = client;
										signal.throwIfAborted();
										const response = await protocolRequest(signal, (signal) =>
											client.request(
												{
													method: "tools/call",
													params: { name: tool.name, arguments: args },
												},
												CallToolResultSchema,
												{ signal, timeout: callTimeout },
											),
										);
										for (const item of response.content) {
											api.output(
												item.type === "text" ? `${item.text}\n` : `[MCP ${item.type} content omitted]\n`,
											);
										}
										if (response.content.length === 0 && response.structuredContent !== undefined) {
											api.output(JSON.stringify(response.structuredContent));
										}
										const { text, truncated } = api.retainedOutput();
										const structured = response.structuredContent;
										const structuredOutput: JsonObject = {
											isError: response.isError ?? false,
											content: text ? [{ type: "text", text }] : [],
											truncated,
											structuredContentOmitted: false,
										};
										if (structured) {
											if (Buffer.byteLength(JSON.stringify(structured)) <= outputBytes) {
												structuredOutput.structuredContent = copyJson(structured);
											} else {
												structuredOutput.structuredContentOmitted = true;
											}
										}
										return { isError: response.isError, structuredOutput };
									} catch (error) {
										// An expired HTTP session requires initializing again, never replaying the call.
										if (live && error instanceof StreamableHTTPError && error.code === 404) {
											await live.close().catch(() => undefined);
										}
										return {
											isError: true,
											output: [
												{
													type: "text",
													text: `MCP call to ${name} failed or was interrupted; it was not retried.`,
												},
											],
										};
									}
								},
							}),
						);
					}
					cursor = result.nextCursor;
					if (cursor === undefined) {
						if (
							(requested && seen.size !== requested.size) ||
							Object.keys(server.toolExposure ?? {}).some((name) => !seen.has(name))
						) {
							throw new Error("An allowed MCP tool was not discovered");
						}
						return tools;
					}
				}
				throw new Error("MCP tool catalog has too many pages");
			} catch {
				throw new Error(`Could not discover configured tools for Nest MCP server ${name}`);
			}
		},
	};
}

async function untilAborted<T>(signal: AbortSignal, run: () => Promise<T>): Promise<T> {
	signal.throwIfAborted();
	const stopped = Promise.withResolvers<never>();
	const listener = addAbortListener(signal, () =>
		stopped.reject(new Error("MCP request cancelled or timed out")),
	);
	try {
		return await Promise.race([stopped.promise, run()]);
	} finally {
		listener[Symbol.dispose]();
	}
}

function bearerToken(name: string, variable: string | undefined) {
	const token = variable && process.env[variable];
	if (variable && !token) {
		throw new Error(`Missing bearer token for Nest MCP server ${name}`);
	}
	return token;
}

function stdioTransport(server: Extract<McpServers[string], { command: string }>, directory: string) {
	const env = { ...server.env };
	for (const key of server.inheritEnv ?? []) {
		const value = process.env[key];
		if (value !== undefined) {
			env[key] = value;
		}
	}
	return new StdioClientTransport({
		command: server.command,
		args: server.args,
		cwd: server.cwd ?? directory,
		env,
		stderr: "ignore",
	});
}
