// Parse operator-owned MCP server declarations without resolving credentials.
import { isAbsolute } from "node:path";
import { arr, bool, compile, int, lit, map, obj, opt, str, union } from "@earendil-works/pi-schema";
import type { Static } from "@earendil-works/pi-schema";

const envName = str({ pattern: "^[A-Za-z_][A-Za-z0-9_]*$" });
const toolNames = opt(arr(str({ pattern: "^[A-Za-z0-9_-]{1,46}$" }), { minItems: 1, maxItems: 64 }));
const exposure = union([lit("codemode"), lit("deferred"), lit("direct")]);
const oauth = obj({
	issuer: str({ minLength: 1 }),
	clientId: opt(str({ minLength: 1, maxLength: 2048 })),
	clientSecretEnv: opt(envName),
	callbackPort: opt(int({ minimum: 1024, maximum: 65_535 })),
	scope: opt(str({ minLength: 1, maxLength: 2048 })),
});
const shared = {
	enabled: opt(bool()),
	description: opt(str({ minLength: 1, maxLength: 240 })),
	tools: toolNames,
	timeout: opt(int({ minimum: 1, maximum: 300 })),
	exposure: opt(exposure),
	toolExposure: opt(map(exposure)),
};

export const mcpServersSchema = map(
	union([
		obj({
			...shared,
			command: str({ minLength: 1 }),
			args: opt(arr(str(), { maxItems: 64 })),
			cwd: opt(str({ minLength: 1 })),
			env: opt(map(str())),
			inheritEnv: opt(arr(envName, { maxItems: 32 })),
		}),
		obj({ ...shared, url: str({ minLength: 1 }), bearerTokenEnv: opt(envName), oauth: opt(oauth) }),
	]),
);

export type McpServers = Static<typeof mcpServersSchema>;
export type McpOAuthSettings = Static<typeof oauth>;
const check = compile(mcpServersSchema);

/** Validate absolute local paths and exact HTTP endpoints before starting any MCP server. */
export function validateMcpServers(value: unknown): McpServers {
	if (!check.check(value) || Object.keys(value).length > 16) {
		throw new Error("Invalid Nest MCP configuration");
	}
	for (const [name, server] of Object.entries(value)) {
		if (name.length > 10 || !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(name)) {
			throw new Error("Invalid Nest MCP server name");
		}
		const overrides = Object.keys(server.toolExposure ?? {});
		if (
			overrides.length > 64 ||
			overrides.some(
				(name) => !/^[A-Za-z0-9_-]{1,46}$/.test(name) || (server.tools && !server.tools.includes(name)),
			)
		) {
			throw new Error(`Invalid tool exposure for Nest MCP server ${name}`);
		}
		if ("command" in server) {
			if (!isAbsolute(server.command) || (server.cwd !== undefined && !isAbsolute(server.cwd))) {
				throw new Error(`Nest MCP server ${name} requires absolute command and cwd paths`);
			}
			if (Object.keys(server.env ?? {}).some((key) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key))) {
				throw new Error(`Invalid environment key for Nest MCP server ${name}`);
			}
		} else {
			if (
				server.oauth &&
				(server.bearerTokenEnv ||
					(server.oauth.clientSecretEnv && !server.oauth.clientId) ||
					!mcpEndpoint(server.oauth.issuer))
			) {
				throw new Error(`Invalid OAuth settings for Nest MCP server ${name}`);
			}
			if (!mcpEndpoint(server.url)) {
				throw new Error(`Nest MCP server ${name} requires an HTTPS endpoint or IPv4 loopback HTTP`);
			}
		}
	}
	return value;
}

/** Parse an exact operator endpoint; only IPv4 loopback may use plain HTTP. */
export function mcpEndpoint(value: string) {
	const url = URL.parse(value);
	return url &&
		!url.username &&
		!url.password &&
		!url.hash &&
		!url.search &&
		(url.protocol === "https:" || (url.protocol === "http:" && url.hostname === "127.0.0.1"))
		? url
		: undefined;
}
