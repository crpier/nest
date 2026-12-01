// Bind authorization-code and refresh grants to the operator's exact MCP resource and issuer.
import {
	buildDiscoveryUrls,
	exchangeAuthorization,
	refreshAuthorization,
	registerClient,
	startAuthorization,
} from "@modelcontextprotocol/sdk/client/auth.js";
import { OAuthMetadataSchema } from "@modelcontextprotocol/sdk/shared/auth.js";
import type { OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import { mcpEndpoint } from "./mcp-config.ts";
import type { McpOAuthSettings } from "./mcp-config.ts";
import { boundedMcpFetch } from "./mcp-http.ts";
import { awaitMcpAuthorization } from "./mcp-oauth-callback.ts";
import { mcpOAuthStore } from "./mcp-oauth-store.ts";
import type { McpOAuthAccount } from "./mcp-oauth-store.ts";

const requestTimeout = 5000;

type OAuthTarget = { name: string; directory: string; serverUrl: string; settings: McpOAuthSettings };

/** Sign in as a public registered client, or use the operator's pre-registered client. */
export async function loginMcpOAuth(target: OAuthTarget, announce: (url: URL) => void, signal: AbortSignal) {
	const issuer = new URL(target.settings.issuer);
	const resource = new URL(target.serverUrl).href;
	const metadata = await discover(target.settings.issuer, signal);
	if (!metadata.code_challenge_methods_supported?.includes("S256")) {
		throw new Error("The MCP OAuth issuer must advertise S256 PKCE");
	}
	if (!trustedIssuerEndpoint(issuer, metadata.authorization_endpoint)) {
		throw new Error("Unsafe MCP OAuth authorization endpoint");
	}
	const { clientId, callbackPort, scope } = target.settings;
	const account = await awaitMcpAuthorization(
		{
			issuer: target.settings.issuer,
			requireIssuer: metadata.authorization_response_iss_parameter_supported === true,
		},
		callbackPort ?? (clientId ? 1456 : 0),
		signal,
		async (redirectUrl, state, waitForCode) => {
			const registration = clientId
				? undefined
				: await registerClient(issuer, {
						metadata: withTrustedRegistration(issuer, metadata),
						clientMetadata: {
							client_name: "Nest",
							redirect_uris: [redirectUrl.href],
							token_endpoint_auth_method: "none",
							grant_types: ["authorization_code", "refresh_token"],
							response_types: ["code"],
						},
						scope,
						fetchFn: issuerFetch(issuer, signal),
					});
			if (
				registration &&
				(registration.client_secret !== undefined ||
					(registration.token_endpoint_auth_method ?? "none") !== "none")
			) {
				throw new Error("MCP OAuth dynamic registration must return a public client");
			}
			const client = registration ?? clientInformation(clientId ?? "", target.settings);
			const fields = { metadata, clientInformation: client, resource };
			const { authorizationUrl, codeVerifier } = await startAuthorization(issuer, {
				...fields,
				redirectUrl,
				state,
				scope,
			});
			announce(authorizationUrl);
			const authorizationCode = await waitForCode();
			const tokens = await exchangeAuthorization(issuer, {
				...fields,
				redirectUri: redirectUrl,
				authorizationCode,
				codeVerifier,
				fetchFn: issuerFetch(issuer, signal),
			});
			return saveTokens(
				{
					resource,
					issuer: target.settings.issuer,
					configuredClientId: clientId,
					scope,
					clientId: client.client_id,
					tokenEndpoint: new URL(metadata.token_endpoint).href,
				},
				tokens,
			);
		},
	);
	await mcpOAuthStore(target.directory, target.name).save(account);
}

/** Return an installation-owned bearer source. Never repeat MCP calls to recover auth. */
export function openMcpOAuth(target: OAuthTarget, lifetime: AbortSignal) {
	const store = mcpOAuthStore(target.directory, target.name);
	const issuer = new URL(target.settings.issuer);
	const resource = new URL(target.serverUrl).href;
	let account: McpOAuthAccount | undefined;
	let loaded = false;
	let rejected: string | undefined;
	let pending: Promise<string> | undefined;

	return {
		token() {
			lifetime.throwIfAborted();
			pending ??= prepare().finally(() => {
				pending = undefined;
			});
			return pending;
		},
		reject(token: string) {
			if (account?.accessToken === token) {
				rejected = token;
			}
		},
		async drain() {
			await pending?.catch(() => undefined);
		},
	};

	async function prepare() {
		if (!loaded) {
			account = await store.read();
			loaded = true;
		}
		if (
			!account ||
			account.issuer !== target.settings.issuer ||
			account.resource !== resource ||
			account.configuredClientId !== target.settings.clientId ||
			account.scope !== target.settings.scope
		) {
			throw new Error("MCP OAuth sign-in is required for this server");
		}
		const expired = account.expiresAt !== undefined && Date.now() >= account.expiresAt;
		const nearExpiry = account.expiresAt !== undefined && Date.now() + 5000 >= account.expiresAt;
		if (account.accessToken !== rejected && !expired && (!nearExpiry || !account.refreshToken)) {
			return account.accessToken;
		}
		if (!account.refreshToken) {
			throw new Error("MCP OAuth sign-in is required for this server");
		}
		const signal = AbortSignal.timeout(requestTimeout);
		const metadata = await discover(target.settings.issuer, AbortSignal.any([lifetime, signal]));
		if (new URL(metadata.token_endpoint).href !== account.tokenEndpoint) {
			throw new Error("MCP OAuth token endpoint changed; sign in again");
		}
		lifetime.throwIfAborted();
		// Once sent, let a refresh finish within its deadline so shutdown can save a rotated token.
		const tokens = await refreshAuthorization(issuer, {
			metadata,
			clientInformation: clientInformation(account.clientId, target.settings),
			resource,
			refreshToken: account.refreshToken,
			fetchFn: issuerFetch(issuer, signal),
		});
		const next = saveTokens(account, tokens);
		// A refresh may rotate credentials even when the requesting call was cancelled.
		await store.save(next);
		account = next;
		rejected = undefined;
		return next.accessToken;
	}
}

function saveTokens(
	account: Omit<McpOAuthAccount, "accessToken" | "refreshToken" | "expiresAt">,
	tokens: OAuthTokens,
): McpOAuthAccount {
	if (tokens.token_type.toLowerCase() !== "bearer") {
		throw new Error("MCP OAuth returned an unsupported token type");
	}
	return {
		...account,
		accessToken: tokens.access_token,
		refreshToken: tokens.refresh_token,
		expiresAt:
			tokens.expires_in === undefined ? undefined : Date.now() + Math.floor(tokens.expires_in * 1000),
	};
}

function clientInformation(clientId: string, settings: McpOAuthSettings) {
	const secret = settings.clientSecretEnv && process.env[settings.clientSecretEnv];
	if (settings.clientSecretEnv && !secret) {
		throw new Error("Missing configured MCP OAuth client secret");
	}
	return { client_id: clientId, client_secret: secret };
}

async function discover(identifier: string, signal: AbortSignal) {
	const issuer = new URL(identifier);
	const fetchMetadata = issuerFetch(issuer, signal);
	for (const { url } of buildDiscoveryUrls(issuer)) {
		const response = await fetchMetadata(url, { headers: { Accept: "application/json" } });
		if (!response.ok) {
			await response.body?.cancel();
			if (response.status >= 500) {
				break;
			}
			continue;
		}
		// Both discovery documents carry these OAuth fields. The SDK's OIDC parser strips the RFC 9207 flag.
		const metadata = OAuthMetadataSchema.parse(await response.json());
		if (metadata.issuer === identifier && trustedIssuerEndpoint(issuer, metadata.token_endpoint)) {
			return metadata;
		}
		break;
	}
	throw new Error("Invalid metadata for the configured MCP OAuth issuer");
}

function withTrustedRegistration<T extends { registration_endpoint?: string }>(issuer: URL, metadata: T): T {
	if (!metadata.registration_endpoint || !trustedIssuerEndpoint(issuer, metadata.registration_endpoint)) {
		throw new Error("MCP OAuth needs a trusted registration endpoint or a configured client ID");
	}
	return metadata;
}

function trustedIssuerEndpoint(issuer: URL, value: string) {
	return mcpEndpoint(value)?.origin === issuer.origin;
}

function issuerFetch(issuer: URL, signal: AbortSignal): typeof boundedMcpFetch {
	return (input, init) => {
		// The SDK's FetchLike may pass a Request rather than a URL.
		// oxlint-disable-next-line @nkzw/no-instanceof
		const url = input instanceof Request ? input.url : String(input);
		if (!trustedIssuerEndpoint(issuer, url)) {
			throw new Error("MCP OAuth request does not match the configured issuer");
		}
		return boundedMcpFetch(input, {
			...init,
			signal: AbortSignal.any([signal, AbortSignal.timeout(requestTimeout)]),
		});
	};
}
