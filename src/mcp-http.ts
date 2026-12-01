// Apply request deadlines and byte limits before the MCP SDK parses HTTP responses.
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InitializeRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const maxResponseBytes = 2 * 1024 * 1024;
const headerTimeoutMs = 5000;

/** Use an exact endpoint, with no redirects or background SSE resumption. */
export function mcpHttpTransport(
	url: URL,
	authorization: { token(): string | undefined | Promise<string | undefined>; reject?(token: string): void },
	requestSignal: () => AbortSignal | undefined,
) {
	let firstPost = true;
	return new StreamableHTTPClientTransport(url, {
		reconnectionOptions: {
			maxRetries: 0,
			initialReconnectionDelay: 0,
			maxReconnectionDelay: 0,
			reconnectionDelayGrowFactor: 1,
		},
		async fetch(input, init) {
			// The optional GET event stream belongs to the connection, not to the initialize POST.
			const events = init?.method === "GET";
			const scope = events ? undefined : requestSignal();
			const headers = new AbortController();
			const deadline = events ? setTimeout(() => headers.abort(), headerTimeoutMs) : undefined;
			deadline?.unref();
			// Protocol notifications can be emitted outside the request's async context.
			const signals = [events ? headers.signal : (scope ?? AbortSignal.timeout(headerTimeoutMs))];
			if (init?.signal) {
				signals.push(init.signal);
			}
			try {
				const signal = AbortSignal.any(signals);
				const initialize =
					authorization.reject &&
					firstPost &&
					init?.method === "POST" &&
					typeof init.body === "string" &&
					InitializeRequestSchema.safeParse(JSON.parse(init.body)).success;
				if (init?.method === "POST") {
					firstPost = false;
				}
				const response = await send();
				if (initialize && response.status === 401) {
					// Refresh only the handshake, never resend a tool call.
					await response.body?.cancel();
					return await send();
				}
				return response;

				async function send() {
					signal.throwIfAborted();
					const token = await authorization.token();
					signal.throwIfAborted();
					const headers = new Headers(init?.headers);
					if (token) {
						headers.set("Authorization", `Bearer ${token}`);
					}
					const response = await boundedMcpFetch(input, { ...init, headers, signal });
					if (response.status === 401 && token) {
						authorization.reject?.(token);
					}
					return response;
				}
			} finally {
				clearTimeout(deadline);
			}
		},
	});
}

/** Reject redirects and bound the response stream before any SDK parser reads it. */
export async function boundedMcpFetch(
	input: Parameters<typeof fetch>[0],
	init?: RequestInit,
): Promise<Response> {
	const response = await fetch(input, { ...init, redirect: "error" });
	if (!response.body) {
		return response;
	}
	let bytes = 0;
	const body = response.body.pipeThrough(
		new TransformStream<Uint8Array, Uint8Array>({
			transform(chunk, controller) {
				bytes += chunk.byteLength;
				if (bytes > maxResponseBytes) {
					throw new Error("MCP HTTP response exceeded the byte limit");
				}
				controller.enqueue(chunk);
			},
		}),
	);
	return new Response(body, response);
}
