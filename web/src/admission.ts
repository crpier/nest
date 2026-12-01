import { createSignal, onCleanup } from "solid-js";

export type OrderedWrite = "input" | "switch-model" | "compact-here" | "claude-code";
type Placement = { operation: OrderedWrite; requestId: string };

/** Coordinate browser writes without taking over the daemon's queue. */
export function branchAdmission(scope: string, chat: number, mode: "chat" | "picker") {
	const key = `${scope}:admission:${chat}`;
	const [holder, setHolder] = createSignal(mode === "chat" ? readPlacement(key) : undefined);
	const listeners = new Set<() => void>();
	function update() {
		setHolder(readPlacement(key));
		for (const listener of listeners) {
			listener();
		}
	}
	function onStorage(event: StorageEvent) {
		if (event.storageArea === localStorage && (event.key === key || event.key === null)) {
			update();
		}
	}
	if (mode === "chat") {
		window.addEventListener("storage", onStorage);
		onCleanup(() => window.removeEventListener("storage", onStorage));
	}

	return {
		holder,
		onChange(listener: () => void) {
			listeners.add(listener);
			onCleanup(() => {
				listeners.delete(listener);
			});
		},
		reserve(ticket: Placement, persist: () => void, signal: AbortSignal) {
			return navigator.locks.request(key, { signal }, () => {
				const previous = readPlacement(key);
				if (previous && previous.requestId !== ticket.requestId) {
					setHolder(previous);
					return false;
				}
				// Store the payload first; no POST is dispatched until both records exist.
				persist();
				if (!previous) {
					localStorage.setItem(key, JSON.stringify(ticket));
				}
				setHolder(previous ?? ticket);
				return true;
			});
		},
		settle(requestId: string) {
			return navigator.locks.request(key, () => {
				if (readPlacement(key)?.requestId === requestId) {
					localStorage.removeItem(key);
					update();
				}
			});
		},
	};
}

function readPlacement(key: string): Placement | undefined {
	try {
		const item: unknown = JSON.parse(localStorage.getItem(key) ?? "null");
		if (
			item &&
			typeof item === "object" &&
			"operation" in item &&
			"requestId" in item &&
			typeof item.requestId === "string" &&
			(item.operation === "input" ||
				item.operation === "switch-model" ||
				item.operation === "compact-here" ||
				item.operation === "claude-code")
		) {
			return { operation: item.operation, requestId: item.requestId };
		}
	} catch {
		/* Browser storage is not a trusted write. */
	}
	return undefined;
}
