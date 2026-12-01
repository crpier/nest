import { request as send } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";

const routes = new Map<string, string>(
	[
		[
			"GET",
			String.raw`(?:chats/\d+/)?(?:view|history|watch|tree|prompt|model|checkout|fork|switch-model|compact-here|compaction|merge-back|auto-name|jobs|delegate-cancellation|settlement|claude-code)|models|project/chats|sessions`,
		],
		[
			"POST",
			String.raw`(?:chats/\d+/)?(?:input|steer|stop|withdraw-prompt|fork|cancel-fork|switch-model|compact-here|compaction|cancel-compaction|merge-back|cancel-merge-back|title|branch-title|auto-name|delegate-cancellation|settlement|claude-code|jobs/\d+/(?:cancel|acknowledge))|project/chats`,
		],
	].map(([method, paths]) => [method, `^(?:${paths})$`]),
);

export type MachineSocket = { id: string; label: string; socket: string };

export function attachBrowser(socketPath: string, machines: ReadonlyArray<MachineSocket>) {
	const remote = new Map(machines.map(({ id, socket }) => [id, socket]));
	const directory = [
		{ id: "local", label: "This machine" },
		...machines.map(({ id, label }) => ({ id, label })),
	];
	return (request: IncomingMessage, response: ServerResponse, next: () => void) => {
		const origin = request.headers.origin;
		const authority = `127.0.0.1:${request.socket.localPort}`;
		if (
			request.socket.remoteAddress !== "127.0.0.1" ||
			request.headers.host !== authority ||
			(origin !== undefined && origin !== `http://${authority}`)
		) {
			response.writeHead(403).end();
			return;
		}
		const path = request.url ?? "/";
		if (!path.startsWith("/api/")) {
			next();
			return;
		}
		if (request.headers["x-nest-client"] !== "web" || request.headers["sec-fetch-site"] === "cross-site") {
			response.writeHead(403).end();
			return;
		}
		const method = request.method ?? "";
		if (path === "/api/machines" && method === "GET") {
			response
				.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" })
				.end(JSON.stringify({ machines: directory }));
			return;
		}
		const qualified = /^\/api\/machines\/([a-z0-9-]+)(\/.*)$/.exec(path);
		const targetSocket = qualified ? remote.get(qualified[1]) : socketPath;
		if (!targetSocket) {
			response.writeHead(404).end();
			return;
		}
		const targetPath = qualified?.[2] ?? path.slice(4);
		const route = targetPath.slice(1).split("?", 1)[0];
		const expected = request.headers["x-nest-installation"];
		const discover = route === "installation" && method === "GET";
		if (
			!discover &&
			(typeof expected !== "string" || !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/.test(expected))
		) {
			response
				.writeHead(409, { "content-type": "application/json" })
				.end(JSON.stringify({ error: "The attached installation changed. Reload Nest before sending." }));
			return;
		}
		const accepted = routes.get(method);
		if (!discover && (!accepted || !new RegExp(accepted).test(route))) {
			response.writeHead(404).end();
			return;
		}
		const upstream = send(
			{
				socketPath: targetSocket,
				// Resolve the configured socket on each request rather than reusing a connection to its previous owner.
				agent: false,
				path: discover ? "/identity" : `/installations/${expected}${targetPath}`,
				method,
				headers: { "content-type": "application/json" },
			},
			(result) => {
				response.writeHead(result.statusCode ?? 502, {
					"content-type": result.headers["content-type"] ?? "application/json",
					"cache-control": "no-store",
					"x-content-type-options": "nosniff",
				});
				result.on("error", () => response.destroy());
				result.pipe(response);
			},
		);
		upstream.on("error", () => {
			if (response.headersSent) {
				response.destroy();
			} else {
				response
					.writeHead(503, { "content-type": "application/json" })
					.end(JSON.stringify({ error: "Nest daemon unavailable" }));
			}
		});
		response.on("close", () => upstream.destroy());
		request.on("error", () => upstream.destroy());
		request.pipe(upstream);
	};
}
