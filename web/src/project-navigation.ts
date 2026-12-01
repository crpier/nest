import { batch, createSignal, onCleanup } from "solid-js";
import { definitelyRejected } from "./api.ts";
import type { MachineClient } from "./api.ts";

export type Chat = number | "select";
export type ProjectChat = { id: number; checkout: string; title?: string };
type Creation = { checkout: string; requestId: string };

export function projectNavigation({ scope, root, api, id: machine }: MachineClient) {
	const key = `${scope}:creation`;
	const [locationMismatch, setLocationMismatch] = createSignal(!bindLocation(scope));
	const [chat, setChat] = createSignal(locationMismatch() ? "select" : chatFromUrl(root));
	const [project, setProject] = createSignal(projectFromState(history.state, scope));
	const [sessions, setSessions] = createSignal<Array<ProjectChat>>([]);
	const [listIssue, setListIssue] = createSignal("");
	const [busy, setBusy] = createSignal(false);
	const [error, setError] = createSignal("");
	const [creation, setCreation] = createSignal(readCreation(key));
	let uncertainCreation: string | undefined;
	let listing: AbortController | undefined;
	let action: AbortController | undefined;

	function cancelAction() {
		action?.abort();
		action = undefined;
		setBusy(false);
	}

	function restoreLocation() {
		if (machineFromUrl() !== machine) {
			return;
		}
		cancelAction();
		const mismatch = !bindLocation(scope);
		batch(() => {
			setError("");
			setLocationMismatch(mismatch);
			setChat(mismatch ? "select" : chatFromUrl(root));
			setProject(projectFromState(history.state, scope));
			setSessions([]);
			setListIssue("");
		});
		listCurrent();
	}
	const syncCreation = (event: StorageEvent) => {
		if (event.storageArea === localStorage && (event.key === key || event.key === null)) {
			const saved = readCreation(key);
			setCreation(saved);
			if (uncertainCreation && saved?.requestId !== uncertainCreation) {
				uncertainCreation = undefined;
				setError(
					"The saved creation was cleared in another tab. Check the project sessions before creating another.",
				);
			}
		}
	};
	window.addEventListener("popstate", restoreLocation);
	window.addEventListener("storage", syncCreation);
	onCleanup(() => {
		window.removeEventListener("popstate", restoreLocation);
		window.removeEventListener("storage", syncCreation);
		action?.abort();
		listing?.abort();
	});

	function listCurrent(afterCreation = false) {
		listing?.abort();
		const checkout = project();
		if (!checkout) {
			return;
		}
		const controller = new AbortController();
		listing = controller;
		void listSessions(api, checkout, controller.signal).then(
			(items) => {
				if (!controller.signal.aborted) {
					setSessions(items);
				}
			},
			(error_: unknown) => {
				if (!controller.signal.aborted) {
					setListIssue(
						afterCreation
							? "Session created, but the project list could not refresh."
							: error_ instanceof Error
								? error_.message
								: "Could not load project sessions.",
					);
				}
			},
		);
	}
	listCurrent();

	function open(id: Chat, checkout = project()) {
		pushDestination(machine, scope, id, root, checkout);
		batch(() => {
			setLocationMismatch(false);
			setChat(id);
			setProject(checkout);
		});
	}

	async function select(checkout: string, operation: "list" | "create" | "recover") {
		if (busy()) {
			return false;
		}
		const controller = new AbortController();
		const { signal } = controller;
		action = controller;
		setBusy(true);
		uncertainCreation = undefined;
		setError("");
		setListIssue("");
		try {
			if (operation === "list") {
				const items = await listSessions(api, checkout, signal);
				if (signal.aborted) {
					return false;
				}
				listing?.abort();
				batch(() => {
					setSessions(items);
					open("select", checkout);
				});
				return true;
			}
			const intent = await navigator.locks.request(key, { signal }, () => {
				const saved = readCreation(key);
				setCreation(saved);
				if (operation === "recover") {
					if (!saved) {
						throw new Error("No saved session creation to recover.");
					}
					return saved;
				}
				if (saved) {
					throw new Error("Recover the previous session creation first.");
				}
				if (!checkout) {
					throw new Error("Enter a checkout path.");
				}
				const next = { checkout, requestId: crypto.randomUUID() };
				localStorage.setItem(key, JSON.stringify(next));
				setCreation(next);
				return next;
			});
			const query = new URLSearchParams(intent);
			let created: ProjectChat;
			try {
				created = await api<ProjectChat>(`/project/chats?${query}`, {
					post: true,
					signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
				});
			} catch (error_) {
				if (definitelyRejected(error_) && !signal.aborted) {
					await clearCreation(intent.requestId);
					throw error_;
				}
				uncertainCreation = readCreation(key)?.requestId === intent.requestId ? intent.requestId : undefined;
				throw new Error(
					uncertainCreation
						? "Creation outcome unknown. Recover the saved request to avoid duplicates."
						: "The saved creation was cleared in another tab. Check the project sessions before creating another.",
					{
						cause: error_,
					},
				);
			}
			if (signal.aborted) {
				return false;
			}
			batch(() => {
				setSessions(
					project() === intent.checkout
						? [...sessions().filter(({ id }) => id !== created.id), created]
						: [created],
				);
				open(created.id, intent.checkout);
			});
			listCurrent(true);
			await clearCreation(intent.requestId);
			return true;
		} catch (error_) {
			if (!signal.aborted) {
				setError(error_ instanceof Error ? error_.message : "Could not open project");
			}
			return false;
		} finally {
			if (action === controller) {
				action = undefined;
				setBusy(false);
			}
		}
	}

	function clearCreation(id: string) {
		return navigator.locks.request(key, () => {
			if (readCreation(key)?.requestId === id) {
				localStorage.removeItem(key);
			}
			setCreation(readCreation(key));
		});
	}

	return {
		chat,
		project,
		sessions,
		listIssue: () =>
			locationMismatch()
				? "This session link belongs to a different installation. Choose a session to continue."
				: listIssue(),
		busy,
		cancelAction,
		refreshProjects: () => listCurrent(),
		error,
		creation,
		open,
		openListed: (id: number, checkout: string) => {
			const changed = checkout !== project();
			batch(() => {
				open(id, checkout);
				if (changed) {
					setSessions([]);
					setListIssue("");
				}
			});
			if (changed) {
				listCurrent();
			}
		},
		select,
		openPicker: () => {
			setError("");
			setCreation(readCreation(key));
		},
	};
}

export function machineFromUrl() {
	return new URLSearchParams(location.search).get("machine") ?? "local";
}

export function pushDestination(machine: string, scope: string, id: Chat, root: number, checkout: string) {
	const url = new URL(location.href);
	writeDestination(url, machine, id, root);
	url.searchParams.delete("installation");
	if (
		url.href !== location.href ||
		scopeOf(history.state) !== scope ||
		checkout !== projectFromState(history.state, scope)
	) {
		history.pushState({ scope, checkout }, "", url);
	}
}

/** A copied link must not open the same numeric ID on a replacement daemon. */
export function destinationLink(client: Pick<MachineClient, "id" | "root" | "scope">, id: number) {
	const url = new URL(location.pathname, location.origin);
	writeDestination(url, client.id, id, client.root);
	url.searchParams.set("installation", client.scope);
	return url.href;
}

function writeDestination(url: URL, machine: string, id: Chat, root: number) {
	if (machine === "local") {
		url.searchParams.delete("machine");
	} else {
		url.searchParams.set("machine", machine);
	}
	if (id === root) {
		url.searchParams.delete("chat");
	} else {
		url.searchParams.set("chat", String(id));
	}
}

// Attach new links to the installation that resolves them. Reload/Back must not reinterpret a bound session ID.
function bindLocation(scope: string) {
	const installation = new URL(location.href).searchParams.get("installation");
	if (installation !== null && installation !== scope) {
		return false;
	}
	const saved = scopeOf(history.state);
	if (saved !== undefined) {
		return saved === scope;
	}
	history.replaceState({ scope, checkout: "" }, "");
	return true;
}

function scopeOf(state: unknown) {
	return state && typeof state === "object" && "scope" in state && typeof state.scope === "string"
		? state.scope
		: undefined;
}

function chatFromUrl(root: number): Chat {
	const value = new URLSearchParams(location.search).get("chat");
	if (value === "select") {
		return value;
	}
	const id = Number(value);
	return /^\d+$/.test(value ?? "") && Number.isSafeInteger(id) && id > 0 ? id : root;
}

function projectFromState(state: unknown, scope: string) {
	return state &&
		typeof state === "object" &&
		"scope" in state &&
		state.scope === scope &&
		"checkout" in state &&
		typeof state.checkout === "string"
		? state.checkout
		: "";
}

async function listSessions(api: MachineClient["api"], checkout: string, signal: AbortSignal) {
	const query = new URLSearchParams({ checkout });
	const deadline = AbortSignal.timeout(5000);
	try {
		return (
			await api<{ chats: Array<ProjectChat> }>(`/project/chats?${query}`, {
				signal: AbortSignal.any([signal, deadline]),
			})
		).chats;
	} catch (error) {
		if (deadline.aborted) {
			throw new Error("Project sessions did not respond. Try opening the project again.", { cause: error });
		}
		throw error;
	}
}

function readCreation(key: string): Creation | undefined {
	try {
		const raw: unknown = JSON.parse(localStorage.getItem(key) ?? "null");
		if (
			raw &&
			typeof raw === "object" &&
			"checkout" in raw &&
			typeof raw.checkout === "string" &&
			"requestId" in raw &&
			typeof raw.requestId === "string"
		) {
			return { checkout: raw.checkout, requestId: raw.requestId };
		}
	} catch {
		/* Invalid browser storage is not a request. */
	}
	return undefined;
}
