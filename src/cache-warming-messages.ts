// Capture and replay a vetted HTTP Messages request without invoking provider auth or adapter state.
type Fetch = typeof globalThis.fetch;
type Route = "anthropic" | "github-copilot";

export type MessagesReplay = {
	url: string;
	headers: Headers;
	body: string;
	model: string;
	ttlMs: number;
	credentialDeadline: number;
	format: "json" | "sse";
};

const maxRequestChars = 2 * 1024 * 1024;
const maxResponseBytes = 64 * 1024;
const requestFields = new Set([
	"model",
	"messages",
	"max_tokens",
	"stream",
	"system",
	"tools",
	"temperature",
	"thinking",
	"output_config",
	"metadata",
	"cache_control",
]);
const historyBlocks = new Set(["text", "thinking", "redacted_thinking", "tool_use", "tool_result"]);

/** Capture only a known stateless Messages route, auth form and replayable payload. */
export function captureMessagesReplay(
	route: Route,
	model: string,
	input: Parameters<Fetch>[0],
	init?: RequestInit,
) {
	try {
		if (
			typeof input !== "string" ||
			typeof init?.body !== "string" ||
			init.method !== "POST" ||
			init.body.length > maxRequestChars
		) {
			return undefined;
		}
		const url = new URL(input);
		if (
			url.protocol !== "https:" ||
			url.port ||
			url.username ||
			url.password ||
			url.pathname !== "/v1/messages" ||
			(url.search !== "" && url.search !== "?beta=true") ||
			url.hash
		) {
			return undefined;
		}
		const headers = new Headers(init.headers);
		const credentialDeadline = authDeadline(route, url.hostname, headers);
		if (credentialDeadline === undefined) {
			return undefined;
		}
		const payload: unknown = JSON.parse(init.body);
		if (
			!object(payload) ||
			Object.keys(payload).some((key) => !requestFields.has(key)) ||
			payload.model !== model ||
			payload.stream !== true ||
			!Number.isSafeInteger(payload.max_tokens) ||
			!Array.isArray(payload.messages) ||
			!payload.messages.every(historyMessage) ||
			(payload.tools !== undefined && (!Array.isArray(payload.tools) || !payload.tools.every(localTool)))
		) {
			return undefined;
		}
		const format = route === "anthropic" ? "json" : "sse";
		// A one-token streaming request cannot satisfy a fixed thinking budget.
		if (format === "sse" && object(payload.thinking) && payload.thinking.type === "enabled") {
			return undefined;
		}
		const ttlMs = shortestCacheTier(payload);
		if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
			return undefined;
		}
		payload.max_tokens = format === "json" ? 0 : 1;
		if (format === "json") {
			delete payload.stream;
		}
		headers.delete("content-length");
		headers.delete("x-stainless-retry-count");
		headers.delete("x-stainless-timeout");
		return {
			url: url.href,
			headers,
			body: JSON.stringify(payload),
			model,
			ttlMs,
			credentialDeadline,
			format,
		} satisfies MessagesReplay;
	} catch {
		return undefined;
	}
}

/** Send once with the original credential and parse only bounded usage evidence. */
export async function refreshMessages(
	wire: MessagesReplay,
	send: Fetch,
	signal: AbortSignal,
): Promise<number> {
	signal.throwIfAborted();
	const response = await send(wire.url, {
		method: "POST",
		headers: wire.headers,
		body: wire.body,
		signal,
		redirect: "error",
	});
	const contentType = response.headers.get("content-type")?.split(";")[0]?.trim();
	if (!response.ok || contentType !== (wire.format === "json" ? "application/json" : "text/event-stream")) {
		await response.body?.cancel();
		return 0;
	}
	const text = await readResponse(response, signal);
	if (wire.format === "json") {
		const response: unknown = JSON.parse(text);
		return messageUsage(response, wire.model, 0) ?? 0;
	}
	let reused: number | undefined;
	for (const frame of text.split(/\r?\n\r?\n/u)) {
		const data = frame
			.split(/\r?\n/u)
			.filter((line) => line.startsWith("data:"))
			.map((line) => line.slice(5).trimStart())
			.join("\n");
		if (!data) {
			continue;
		}
		const event: unknown = JSON.parse(data);
		if (!object(event) || event.type === "error") {
			return 0;
		}
		if (event.type === "message_start") {
			if (reused !== undefined) {
				return 0;
			}
			reused = messageUsage(event.message, wire.model, 1);
			if (reused === undefined) {
				return 0;
			}
		} else if (event.type === "message_delta") {
			if (reused === undefined || !object(event.usage)) {
				return 0;
			}
			const { output_tokens: output, cache_read_input_tokens: read } = event.usage;
			if (
				(output !== undefined && (!tokenCount(output) || output > 1)) ||
				(read !== undefined && !tokenCount(read))
			) {
				return 0;
			}
			// The provider can revise cache reads after message_start, including to zero.
			reused = read ?? reused;
		} else if (event.type === "message_stop") {
			return reused ?? 0;
		}
	}
	return 0;
}

function messageUsage(value: unknown, model: string, limit: number): number | undefined {
	if (!object(value) || value.model !== model || !object(value.usage)) {
		return undefined;
	}
	const { cache_read_input_tokens: read, output_tokens: output } = value.usage;
	return tokenCount(output) && output <= limit && (read === undefined || tokenCount(read))
		? (read ?? 0)
		: undefined;
}

function tokenCount(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

async function readResponse(response: Response, signal: AbortSignal): Promise<string> {
	const reader = response.body?.getReader();
	if (!reader) {
		return "";
	}
	try {
		const decoder = new TextDecoder();
		let text = "";
		let bytes = 0;
		for (;;) {
			signal.throwIfAborted();
			const { done, value } = await reader.read();
			if (done) {
				return text + decoder.decode();
			}
			bytes += value.byteLength;
			if (bytes > maxResponseBytes) {
				throw new Error("Cache warming response exceeds its limit");
			}
			text += decoder.decode(value, { stream: true });
		}
	} finally {
		await reader.cancel();
	}
}

function authDeadline(route: Route, hostname: string, headers: Headers): number | undefined {
	const authorization = headers.get("authorization");
	if (route === "anthropic") {
		return hostname === "api.anthropic.com" && !authorization && headers.get("x-api-key")
			? Infinity
			: undefined;
	}
	if (
		!/^api\.(individual|business|enterprise)\.githubcopilot\.com$/u.test(hostname) ||
		headers.has("x-api-key") ||
		!authorization?.startsWith("Bearer ")
	) {
		return undefined;
	}
	// Copilot's exchanged bearer carries its own Unix expiry. Never refresh auth for a keepalive.
	const expires = /(?:^Bearer |;)exp=(\d+)(?:;|$)/u.exec(authorization)?.[1];
	const deadline = Number(expires) * 1000;
	return Number.isSafeInteger(deadline) && deadline > Date.now() ? deadline : undefined;
}

function historyMessage(value: unknown): boolean {
	return (
		object(value) &&
		(value.role === "user" || value.role === "assistant" || value.role === "system") &&
		(typeof value.content === "string" || (Array.isArray(value.content) && value.content.every(historyBlock)))
	);
}

function historyBlock(value: unknown): boolean {
	if (!object(value) || typeof value.type !== "string") {
		return false;
	}
	if (value.type === "tool_addition") {
		return object(value.tool) && value.tool.type === "tool_definition" && localTool(value.tool.definition);
	}
	if (value.type === "tool_removal") {
		return object(value.tool) && value.tool.type === "tool_reference";
	}
	if (value.type === "image" || value.type === "document") {
		// Re-fetching a URL or resolving a file reference can change the cached prefix.
		return (
			object(value.source) &&
			typeof value.source.data === "string" &&
			(value.source.type === "base64" || (value.type === "document" && value.source.type === "text"))
		);
	}
	return (
		historyBlocks.has(value.type) &&
		(value.type !== "tool_result" ||
			typeof value.content === "string" ||
			(Array.isArray(value.content) && value.content.every(historyBlock)))
	);
}

function localTool(value: unknown): boolean {
	return (
		object(value) &&
		object(value.input_schema) &&
		typeof value.name === "string" &&
		(value.type === undefined || value.type === "custom")
	);
}

function shortestCacheTier(value: unknown): number {
	if (Array.isArray(value)) {
		return value.reduce<number>((ttl, child: unknown) => Math.min(ttl, shortestCacheTier(child)), Infinity);
	}
	if (!object(value)) {
		return Infinity;
	}
	let ttl = Infinity;
	for (const [key, item] of Object.entries(value)) {
		if (key === "cache_control") {
			if (!object(item) || item.type !== "ephemeral") {
				return 0;
			}
			ttl = Math.min(
				ttl,
				item.ttl === "1h" ? 3_600_000 : item.ttl === undefined || item.ttl === "5m" ? 300_000 : 0,
			);
		} else if (key !== "input_schema" && key !== "input") {
			// Schema properties and local tool arguments are data, not cache breakpoints.
			ttl = Math.min(ttl, shortestCacheTier(item));
		}
	}
	return ttl;
}

// JSON values are untrusted at both HTTP boundaries; only the checked fields are read.
// oxlint-disable-next-line quality/no-unsafe-dictionary-type
function object(value: unknown): value is { [key: string]: unknown } {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}
