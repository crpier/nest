import type { clientEntry, clientProgress } from "../../src/client-view.ts";
import type { SessionTree } from "../../src/session-catalog.ts";

export type Entry = ReturnType<typeof clientEntry>;
export type Progress = ReturnType<typeof clientProgress>;
export type Tree = SessionTree;
export type Turn = { conversationId: number; first: number; last: number };
export type Page = { entries: Array<Entry>; before: number | null; turns: Array<Turn> };
export type View = Page & { progress: Progress; conversation: { id: number } };
export type Model = { provider: string; modelId: string };
export type Prompt = { id: number | string; state: string; reason?: string; holder?: number };
export type Draft = { id: string; text: string; operation: "input" | "steer" };

export type Machine = { id: string; label: string };
export type MachineClient = Machine & {
	root: number;
	scope: string;
	api: typeof requestJson;
	watch: typeof readWatch;
};

export async function listMachines() {
	return (await requestJson<{ machines: Array<Machine> }>("/machines")).machines;
}

export async function connectMachine(machine: Machine): Promise<MachineClient> {
	const local = machine.id === "local";
	const prefix = local ? "" : `/machines/${machine.id}`;
	const signal = AbortSignal.timeout(3500);
	const { identity } = await requestJson<{ identity?: string }>(`${prefix}/installation`, { signal });
	if (!identity) {
		throw new Error("Installation identity unavailable");
	}
	const api: typeof requestJson = (path, options) => requestJson(`${prefix}${path}`, options, identity);
	const { root } = await api<Tree>("/tree", { signal });
	return {
		...machine,
		root,
		scope: local ? `nest:${identity}` : `nest:${machine.id}:${identity}`,
		api,
		watch: (path, signal) => readWatch(`${prefix}${path}`, signal, identity),
	};
}

function browserHeaders(installation: string | undefined) {
	const headers = new Headers({ "x-nest-client": "web" });
	if (installation) {
		headers.set("x-nest-installation", installation);
	}
	return headers;
}

export class ApiError extends Error {
	readonly status: number;
	readonly code: string | undefined;
	readonly requestId: string | undefined;
	constructor(status: number, message: string, code?: string, requestId?: string) {
		super(message);
		this.status = status;
		this.code = code;
		this.requestId = requestId;
	}
}

export function endpoint(chat: number, route: string) {
	return `/chats/${chat}${route}`;
}

export function definitelyRejected(error: unknown) {
	return error instanceof ApiError && error.status >= 400 && error.status < 500 && error.status !== 408;
}

async function requestJson<T = object>(
	path: string,
	options: { signal?: AbortSignal; body?: object; post?: boolean } = {},
	installation?: string,
) {
	const requestHeaders = browserHeaders(installation);
	if (options.body) {
		requestHeaders.set("content-type", "application/json");
	}
	const response = await fetch(`/api${path}`, {
		cache: "no-store",
		signal: options.signal,
		method: options.post ? "POST" : "GET",
		headers: requestHeaders,
		body: options.body ? JSON.stringify(options.body) : undefined,
	});
	if (!response.ok) {
		const payload: unknown = await response.json().catch(() => null);
		const message =
			payload && typeof payload === "object" && "error" in payload && typeof payload.error === "string"
				? payload.error
				: `Nest returned HTTP ${response.status}`;
		const code =
			payload && typeof payload === "object" && "code" in payload && typeof payload.code === "string"
				? payload.code
				: undefined;
		const requestId =
			payload &&
			typeof payload === "object" &&
			"requestId" in payload &&
			typeof payload.requestId === "string"
				? payload.requestId
				: undefined;
		throw new ApiError(response.status, message, code, requestId);
	}
	// The same-origin bridge forwards the matching checkout's private Nest protocol.
	const payload: unknown = await response.json();
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion
	return payload as T;
}

async function* readWatch(path: string, signal: AbortSignal, installation?: string) {
	const response = await fetch(`/api${path}`, {
		headers: browserHeaders(installation),
		signal,
		cache: "no-store",
	});
	if (!response.ok || !response.body) {
		throw new ApiError(response.status, "Live connection unavailable");
	}
	const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
	let pending = "";
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) {
				break;
			}
			pending += value;
			let newline: number;
			while ((newline = pending.indexOf("\n")) !== -1) {
				const line = pending.slice(0, newline);
				pending = pending.slice(newline + 1);
				if (line) {
					// Watch frames come from the same version-matched local daemon as /view.
					// oxlint-disable-next-line typescript/no-unsafe-type-assertion
					yield JSON.parse(line) as Progress;
				}
			}
		}
	} finally {
		await reader.cancel().catch(() => undefined);
		reader.releaseLock();
	}
}
