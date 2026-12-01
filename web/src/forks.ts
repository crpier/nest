import { createSignal, onCleanup, onMount } from "solid-js";
import { ApiError, definitelyRejected, endpoint } from "./api.ts";
import type { MachineClient, Model } from "./api.ts";

type Point = "start" | "tip" | number;
type Intent = { id: string; point: Point; model?: Model };
type Outcome =
	| { status: "forked"; branch: number }
	| { status: "queued" }
	| { status: "cancelled"; reason: string };

export function branchForks(
	chat: number,
	{ scope, api }: MachineClient,
	open: (id: number) => void,
	mode: "chat" | "picker",
) {
	const prefix = `${scope}:fork:${chat}:`;
	const focus = `${prefix}selected`;
	const controller = new AbortController();
	const signal = controller.signal;
	const preferred = mode === "chat" ? sessionStorage.getItem(focus) : null;
	const [intent, setIntent] = createSignal(preferred ? readIntent(prefix, preferred) : undefined);
	const [receipt, setReceipt] = createSignal<Outcome>();
	const [error, setError] = createSignal("");
	const [working, setWorking] = createSignal(false);
	const [hasSaved, setHasSaved] = createSignal(mode === "chat" && !!findSavedIntent(prefix));
	function syncFork(event: StorageEvent) {
		if (event.storageArea !== localStorage || !event.key?.startsWith(prefix)) {
			return;
		}
		const current = intent();
		if (current && !readIntent(prefix, current.id) && !working()) {
			clear();
		}
		setHasSaved(!!findSavedIntent(prefix));
	}
	onCleanup(() => {
		controller.abort();
		window.removeEventListener("storage", syncFork);
	});
	onMount(() => {
		if (mode !== "chat") {
			return;
		}
		window.addEventListener("storage", syncFork);
		const saved = intent();
		if (saved) {
			sessionStorage.setItem(focus, saved.id);
			void recover();
		}
	});

	function clear() {
		const saved = intent();
		if (saved) {
			localStorage.removeItem(`${prefix}${saved.id}`);
		}
		sessionStorage.removeItem(focus);
		setIntent(undefined);
		setReceipt(undefined);
		setError("");
		setHasSaved(!!findSavedIntent(prefix));
	}

	async function recoverSaved() {
		if (intent() || working()) {
			return;
		}
		const saved = findSavedIntent(prefix);
		setHasSaved(!!saved);
		if (saved) {
			setIntent(saved);
			sessionStorage.setItem(focus, saved.id);
			await recover();
		}
	}

	async function recover() {
		const saved = intent();
		if (!saved || working()) {
			return;
		}
		setWorking(true);
		try {
			setReceipt(
				await api<Outcome>(endpoint(chat, `/fork?${new URLSearchParams({ requestId: saved.id })}`), {
					signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
				}),
			);
			setError("");
		} catch (error_) {
			if (!signal.aborted) {
				setError(
					error_ instanceof ApiError && error_.status === 404
						? "Delivery unconfirmed. Retry this fork safely."
						: "Cannot check fork status yet.",
				);
			}
		} finally {
			setWorking(false);
		}
	}

	async function request(point?: Point, model?: Model) {
		const existing = intent();
		if (working() || (point !== undefined && existing) || (point === undefined && !existing)) {
			return;
		}
		const saved = existing ?? { id: crypto.randomUUID(), point: point ?? "tip", model };
		setWorking(true);
		try {
			localStorage.setItem(`${prefix}${saved.id}`, JSON.stringify(saved));
			sessionStorage.setItem(focus, saved.id);
			setIntent(saved);
			const query = new URLSearchParams({ requestId: saved.id, point: String(saved.point) });
			if (saved.model) {
				query.set("provider", saved.model.provider);
				query.set("modelId", saved.model.modelId);
			}
			const result = await api<Outcome>(endpoint(chat, `/fork?${query}`), {
				post: true,
				signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
			});
			setReceipt(result);
			setError("");
			if (!signal.aborted && result.status === "forked") {
				clear();
				open(result.branch);
			}
		} catch (error_) {
			if (!signal.aborted) {
				if (definitelyRejected(error_)) {
					clear();
					setError(error_ instanceof Error ? error_.message : "Fork rejected");
				} else {
					setError("Fork outcome unknown. Check status or retry the same request.");
				}
			}
		} finally {
			setWorking(false);
		}
	}

	async function cancel() {
		const saved = intent();
		if (!saved || working()) {
			return;
		}
		setWorking(true);
		try {
			const query = new URLSearchParams({ requestId: saved.id });
			setReceipt(
				await api<Outcome>(endpoint(chat, `/cancel-fork?${query}`), {
					post: true,
					signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
				}),
			);
			setError("");
		} catch (error_) {
			if (!signal.aborted) {
				setError(
					definitelyRejected(error_) && error_ instanceof Error
						? error_.message
						: "Cancellation outcome unknown. Check status before retrying.",
				);
			}
		} finally {
			setWorking(false);
		}
	}

	return { intent, receipt, error, working, hasSaved, clear, request, recover, recoverSaved, cancel };
}

function findSavedIntent(prefix: string) {
	for (let i = 0; i < localStorage.length; i += 1) {
		const key = localStorage.key(i);
		if (key?.startsWith(prefix)) {
			const saved = readIntent(prefix, key.slice(prefix.length));
			if (saved) {
				return saved;
			}
		}
	}
	return undefined;
}

function readIntent(prefix: string, requestId: string): Intent | undefined {
	try {
		const value: unknown = JSON.parse(localStorage.getItem(`${prefix}${requestId}`) ?? "null");
		if (
			!value ||
			typeof value !== "object" ||
			!("id" in value) ||
			value.id !== requestId ||
			!("point" in value)
		) {
			return undefined;
		}
		const { id, point } = value;
		if (
			point === "start" ||
			point === "tip" ||
			(typeof point === "number" && Number.isSafeInteger(point) && point > 0)
		) {
			const model = "model" in value ? value.model : undefined;
			if (model === undefined) {
				return { id, point };
			}
			if (
				model &&
				typeof model === "object" &&
				"provider" in model &&
				typeof model.provider === "string" &&
				"modelId" in model &&
				typeof model.modelId === "string"
			) {
				return { id, point, model: { provider: model.provider, modelId: model.modelId } };
			}
		}
	} catch {
		/* Invalid browser storage is not a request. */
	}
	return undefined;
}
