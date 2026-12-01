// Accept exactly one matching authorization response on IPv4 loopback.
import { randomBytes } from "node:crypto";
import { addAbortListener } from "node:events";
import { createServer } from "node:http";

/** Own the listener and the one-use state for a single interactive sign-in. */
export async function awaitMcpAuthorization<T>(
	identity: { issuer: string; requireIssuer: boolean },
	port: number,
	signal: AbortSignal,
	run: (redirectUrl: URL, state: string, waitForCode: () => Promise<string>) => Promise<T>,
): Promise<T> {
	signal.throwIfAborted();
	const state = randomBytes(32).toString("base64url");
	const code = Promise.withResolvers<string>();
	void code.promise.catch(() => undefined);
	let redirectUrl: URL | undefined;
	let consumed = false;
	const server = createServer({ maxHeaderSize: 8192 }, (req, res) => {
		res.setHeader("Content-Type", "text/plain; charset=utf-8");
		res.setHeader("Cache-Control", "no-store");
		res.setHeader("Referrer-Policy", "no-referrer");
		const url = redirectUrl && req.url && URL.parse(req.url, redirectUrl);
		if (
			!redirectUrl ||
			!url ||
			req.method !== "GET" ||
			req.headers.host !== redirectUrl.host ||
			url.origin !== redirectUrl.origin ||
			url.pathname !== redirectUrl.pathname
		) {
			res.writeHead(404).end("Not found.");
			return;
		}
		const params = url.searchParams;
		const returnedIssuer = params.get("iss");
		const received = params.get("code");
		if (
			consumed ||
			params.getAll("state").length !== 1 ||
			params.get("state") !== state ||
			params.getAll("iss").length > 1 ||
			((returnedIssuer !== null || identity.requireIssuer) && returnedIssuer !== identity.issuer)
		) {
			res.writeHead(400).end("This callback does not match the active Nest sign-in.");
			return;
		}
		if (params.has("error")) {
			consumed = true;
			res.writeHead(400).end("Authorization was not granted. Return to Nest.");
			code.reject(new Error("MCP OAuth authorization was declined"));
			return;
		}
		if (!received || params.getAll("code").length !== 1) {
			res.writeHead(400).end("The callback did not provide a single authorization code.");
			return;
		}
		consumed = true;
		res.end("Nest received the response. Return to the terminal to check the result.");
		code.resolve(received);
	});
	const aborted = addAbortListener(signal, () =>
		code.reject(new Error("Nest MCP sign-in timed out or was interrupted")),
	);
	try {
		await new Promise<void>((resolve, reject) => {
			server.once("error", reject);
			server.listen(port, "127.0.0.1", resolve);
		});
		const address = server.address();
		if (!address || typeof address === "string") {
			throw new Error("Could not bind the MCP OAuth callback");
		}
		redirectUrl = new URL(`http://127.0.0.1:${address.port}/callback`);
		signal.throwIfAborted();
		return await run(redirectUrl, state, () => code.promise);
	} finally {
		aborted[Symbol.dispose]();
		if (server.listening) {
			await new Promise<void>((resolve) => {
				server.close(() => resolve());
				server.closeAllConnections();
			});
		}
	}
}
