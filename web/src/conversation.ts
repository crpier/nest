import { batch, createSignal, onCleanup } from "solid-js";
import { ApiError, definitelyRejected, endpoint } from "./api.ts";
import type { Draft, Entry, MachineClient, Model, Page, Progress, Prompt, Tree, Turn, View } from "./api.ts";

import type { branchAdmission } from "./admission.ts";

type Connection = "connecting" | "connected" | "offline";
type Tracked = Draft & { submittedAt?: number; receipt?: Prompt; error?: string; rejected?: boolean };
export function openConversation(
	chat: number,
	{ api, watch, scope }: MachineClient,
	mode: "chat" | "picker",
	admission: ReturnType<typeof branchAdmission>,
	draftChanged: () => void,
) {
	const abort = new AbortController();
	const { signal } = abort;
	const path = (route: string) => endpoint(chat, route);
	const draftKey = `${scope}:draft:${chat}`;
	const requestPrefix = `${scope}:prompt:${chat}:`;
	const [entries, setEntries] = createSignal<Array<Entry>>([]);
	const [turns, setTurns] = createSignal<Array<Turn>>([]);
	const [before, setBefore] = createSignal<number | null>(null);
	const [progress, setProgress] = createSignal<Progress>();
	const [connection, setConnection] = createSignal<Connection>("connecting");
	const [treeIssue, setTreeIssue] = createSignal("");
	const [issue, setIssue] = createSignal("");
	const [snapshotMode, setSnapshotMode] = createSignal(false);
	const [tree, setTree] = createSignal<Tree>();
	const [model, setModel] = createSignal<Model | null>();
	const [checkout, setCheckout] = createSignal<string | null>();
	const [pending, setPending] = createSignal<Array<Tracked>>(mode === "chat" ? restore(requestPrefix) : []);
	const [text, setText] = createSignal(mode === "chat" ? (sessionStorage.getItem(draftKey) ?? "") : "");
	const [withdrawing, setWithdrawing] = createSignal<ReadonlySet<string>>(new Set());
	const [loadingHistory, setLoadingHistory] = createSignal(false);
	let saved: number | null = null;
	let initialized = false;
	let refreshedThrough: number | null = null;
	const [sending, setSending] = createSignal<{ id: string; controller: AbortController }>();
	let editorRevision = 0;
	let checking = false;
	let checkAgain = false;
	let detailsRevision = 0;
	let retry: ReturnType<typeof setTimeout> | undefined;
	let wake: (() => void) | undefined;
	let attempt: AbortController | undefined;
	onCleanup(() => {
		abort.abort();
		attempt?.abort();
		if (retry !== undefined) {
			clearTimeout(retry);
		}
		wake?.();
	});

	function merge(pages: Array<Page>) {
		const hasEntries = pages.some((page) => page.entries.length > 0);
		const hasTurns = pages.some((page) => page.turns.length > 0);
		if (!hasEntries && !hasTurns) {
			return;
		}
		const known = new Map(hasEntries ? entries().map((entry) => [entry.id, entry]) : []);
		const points = new Map(hasTurns ? turns().map((turn) => [turn.last, turn]) : []);
		for (const page of pages) {
			for (const entry of page.entries) {
				if (!known.has(entry.id)) {
					known.set(entry.id, entry);
				}
			}
			for (const turn of page.turns) {
				points.set(turn.last, turn);
			}
		}
		batch(() => {
			if (hasEntries) {
				setEntries([...known.values()].sort((a, b) => a.id - b.id));
			}
			if (hasTurns) {
				setTurns([...points.values()].sort((a, b) => a.last - b.last));
			}
		});
	}

	async function refreshSnapshot(liveSignal: AbortSignal) {
		const position = saved;
		const latest = await api<View>(path(`/view${position === null ? "" : `?after=${position}`}`), {
			signal: liveSignal,
		});
		const pages = [latest];
		let cursor = latest.before;
		if (position !== null) {
			while (cursor !== null && cursor > position) {
				const page = await api<Page>(path(`/history?before=${cursor}`), { signal: liveSignal });
				pages.push({ ...latest, ...page });
				cursor = page.before;
			}
		}
		batch(() => {
			merge(pages);
			if (!initialized) {
				setBefore(latest.before);
			}
			initialized = true;
			saved = Math.max(saved ?? 0, latest.entries.at(-1)?.id ?? 0) || null;
			setProgress(latest.progress);
		});
		return latest.progress;
	}

	async function refreshDetails(liveSignal: AbortSignal = signal) {
		const requestSignal = AbortSignal.any([liveSignal, AbortSignal.timeout(5000)]);
		const revision = ++detailsRevision;
		const current = () => !liveSignal.aborted && revision === detailsRevision;
		await Promise.allSettled([
			api<Tree>(path("/tree"), { signal: requestSignal }).then(
				(details) => {
					if (current()) {
						batch(() => {
							setTree(details);
							setTreeIssue("");
						});
					}
				},
				() => {
					if (current()) {
						setTreeIssue("Could not load the destination session tree.");
					}
				},
			),
			api<{ checkout: string }>(path("/checkout"), { signal: requestSignal }).then(
				(result) => {
					if (current()) {
						setCheckout(result.checkout);
					}
				},
				(error: unknown) => {
					if (current()) {
						setCheckout(error instanceof ApiError && error.code === "not_project_session" ? null : undefined);
					}
				},
			),
			api<{ model: Model | null }>(path("/model"), { signal: requestSignal }).then(
				({ model: selected }) => {
					if (current()) {
						setModel(selected);
					}
				},
				() => {
					if (current()) {
						setModel(undefined);
					}
				},
			),
		]);
	}

	function changeText(value: string) {
		editorRevision += 1;
		if (value) {
			sessionStorage.setItem(draftKey, value);
		} else {
			sessionStorage.removeItem(draftKey);
		}
		const changed = Boolean(text().trim()) !== Boolean(value.trim());
		setText(value);
		if (changed) {
			draftChanged();
		}
	}

	function update(draft: Tracked) {
		if (draft.receipt?.state === "answered") {
			localStorage.removeItem(`${requestPrefix}${draft.id}`);
		}
		setPending((previous) => {
			const index = previous.findIndex(({ id }) => id === draft.id);
			if (draft.receipt?.state === "answered") {
				return previous.filter(({ id }) => id !== draft.id);
			}
			return index < 0 ? [...previous, draft].sort(bySubmission) : previous.with(index, draft);
		});
	}

	function syncRequest(event: StorageEvent) {
		const key = event.key;
		if (event.storageArea !== localStorage || !key?.startsWith(requestPrefix)) {
			return;
		}
		const id = key.slice(requestPrefix.length);
		if (event.newValue === null) {
			confirmSend(id);
			setPending((previous) => previous.filter((draft) => draft.id !== id));
		} else {
			const saved = decodeDraft(event.newValue, id);
			if (saved && (saved.rejected || !pending().some((draft) => draft.id === id))) {
				update(saved);
				reconcile();
			}
		}
	}

	function reconcile() {
		checkAgain = true;
		if (!checking && !signal.aborted) {
			void readReceipts();
		}
	}

	async function readReceipts() {
		checking = true;
		try {
			while (checkAgain && !signal.aborted) {
				checkAgain = false;
				const unresolved = pending().filter(eligibleReceipt);
				for (let offset = 0; offset < unresolved.length && !signal.aborted; offset += 4) {
					await Promise.allSettled(unresolved.slice(offset, offset + 4).map(refreshReceipt));
				}
			}
		} finally {
			checking = false;
		}
	}

	function eligibleReceipt(draft: Tracked) {
		return (
			!withdrawing().has(draft.id) &&
			!draft.rejected &&
			(!draft.receipt || draft.receipt.state === "queued" || draft.receipt.state === "running")
		);
	}

	async function refreshReceipt(draft: Tracked) {
		const stillCurrent = () => !signal.aborted && pending().includes(draft) && eligibleReceipt(draft);
		if (!stillCurrent()) {
			return;
		}
		try {
			const query = new URLSearchParams({ requestId: draft.id });
			const receipt = await api<Prompt>(path(`/prompt?${query}`), {
				signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
			});
			if (!stillCurrent()) {
				return;
			}
			confirmSend(draft.id);
			if (admission.holder()?.requestId === draft.id) {
				await admission.settle(draft.id);
			}
			if (!stillCurrent()) {
				return;
			}
			if (
				draft.error ||
				draft.receipt?.id !== receipt.id ||
				draft.receipt?.state !== receipt.state ||
				draft.receipt.reason !== receipt.reason ||
				draft.receipt.holder !== receipt.holder
			) {
				update({ ...draft, receipt, error: undefined });
			}
		} catch (error) {
			if (stillCurrent() && sending()?.id !== draft.id) {
				const message =
					error instanceof ApiError && error.status === 404
						? draft.receipt
							? "Receipt status is not available yet."
							: "Delivery unconfirmed. Retry sends the same request."
						: "Could not check receipt status. Refresh to check again.";
				if (draft.error !== message) {
					update({ ...draft, error: message });
				}
			}
		}
	}

	async function refreshBoundary(frame: Progress, prior: Progress | undefined, signal: AbortSignal) {
		if (frame.busy || (!prior?.busy && refreshedThrough === frame.latestEntry)) {
			return false;
		}
		// Completion can become visible at the same entry ID, outside an incremental page.
		const latest = await api<View>(path("/view"), {
			signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
		});
		merge([{ ...latest, entries: [], turns: latest.turns.filter(({ last }) => last <= (saved ?? 0)) }]);
		refreshedThrough = frame.latestEntry;
		return true;
	}

	async function connect() {
		let backoff = 400;
		while (!signal.aborted) {
			attempt = new AbortController();
			const liveSignal = AbortSignal.any([attempt.signal, signal]);
			try {
				await refreshSnapshot(AbortSignal.any([liveSignal, AbortSignal.timeout(5000)]));
				void refreshDetails(liveSignal);
				let firstFrame = true;
				const stream = async () => {
					setSnapshotMode(false);
					for await (const frame of watch(path("/watch"), liveSignal)) {
						setConnection("connected");
						setIssue("");
						backoff = 400;
						const prior = progress();
						const caughtUp = frame.latestEntry === null || (saved !== null && frame.latestEntry <= saved);
						if (!caughtUp) {
							await refreshSnapshot(liveSignal);
						} else if (prior?.latestEntry === frame.latestEntry) {
							setProgress(frame);
						}
						if ((await refreshBoundary(frame, prior, liveSignal)) && !firstFrame) {
							void refreshDetails(liveSignal);
						}
						if (firstFrame || !caughtUp || prior?.busy !== frame.busy || prior?.phase !== frame.phase) {
							reconcile();
						}
						firstFrame = false;
					}
				};
				if (!(await withWatchSlot(liveSignal, stream))) {
					// Extra tabs use snapshots so long-lived streams cannot consume the origin's HTTP connections.
					setSnapshotMode(true);
					setConnection("connected");
					setIssue("");
					backoff = 400;
					reconcile();
					while (!liveSignal.aborted) {
						await delaySnapshot(liveSignal);
						if (liveSignal.aborted) {
							break;
						}
						if (await withWatchSlot(liveSignal, stream)) {
							break;
						}
						const prior = progress();
						const current = await refreshSnapshot(AbortSignal.any([liveSignal, AbortSignal.timeout(5000)]));
						if (await refreshBoundary(current, prior, liveSignal)) {
							void refreshDetails(liveSignal);
						}
						if (
							current.latestEntry !== prior?.latestEntry ||
							current.busy !== prior?.busy ||
							current.phase !== prior?.phase
						) {
							reconcile();
						}
					}
				}
			} catch (error) {
				if (!liveSignal.aborted) {
					setIssue(error instanceof Error ? error.message : "Connection interrupted");
				}
			}
			if (signal.aborted) {
				break;
			}
			attempt.abort();
			detailsRevision += 1;
			batch(() => {
				setCheckout(undefined);
				setModel(undefined);
				setConnection("offline");
			});
			await new Promise<void>((resolve) => {
				wake = () => {
					if (retry !== undefined) {
						clearTimeout(retry);
					}
					resolve();
				};
				retry = setTimeout(resolve, backoff);
			});
			wake = undefined;
			backoff = Math.min(backoff * 2, 5000);
		}
	}
	if (mode === "chat") {
		admission.onChange(reconcile);
		window.addEventListener("storage", syncRequest);
		onCleanup(() => window.removeEventListener("storage", syncRequest));
		void connect();
	}

	function confirmSend(id: string) {
		const active = sending();
		if (active?.id === id) {
			setSending(undefined);
			active.controller.abort();
		}
	}

	async function send(draft: Tracked) {
		if (sending()) {
			return false;
		}
		const existing = pending().find(({ id }) => id === draft.id);
		const submittedAt = existing?.submittedAt ?? Date.now();
		let clearedAt: number | undefined;
		let dispatched = false;
		const active = { id: draft.id, controller: new AbortController() };
		setSending(active);
		try {
			// Every accepted write must already have its own recovery record. Draft edits never touch it.
			const intent = { id: draft.id, text: draft.text, operation: draft.operation, submittedAt };
			const persist = () => localStorage.setItem(`${requestPrefix}${draft.id}`, JSON.stringify(intent));
			if (intent.operation === "input") {
				if (!(await admission.reserve({ operation: "input", requestId: intent.id }, persist, signal))) {
					throw new Error("Resolve the earlier prompt or ordered action before sending a follow-up.");
				}
				if (signal.aborted) {
					return false;
				}
			} else {
				persist();
			}
			if (!existing && text().trim() === draft.text) {
				changeText("");
				clearedAt = editorRevision;
			}
			update(intent);
			dispatched = true;
			const { id } = await api<{ id: Prompt["id"] }>(path(`/${draft.operation}`), {
				post: true,
				body: { requestId: draft.id, text: draft.text },
				signal: AbortSignal.any([signal, active.controller.signal, AbortSignal.timeout(8000)]),
			});
			if (draft.operation === "input") {
				await admission.settle(draft.id);
			}
			if (!signal.aborted && sending() === active && pending().some((item) => item.id === draft.id)) {
				update({ ...draft, submittedAt, receipt: { id, state: "queued" }, error: undefined });
			}
			return true;
		} catch (error) {
			if (active.controller.signal.aborted) {
				return true;
			}
			if (!dispatched) {
				if (!signal.aborted) {
					throw error;
				}
				return false;
			}
			const rejected = definitelyRejected(error);
			const message =
				rejected && error instanceof Error
					? error.message
					: "Delivery unconfirmed. Checking the original request.";
			if (!signal.aborted && pending().some((item) => item.id === draft.id)) {
				const outcome = { ...draft, submittedAt, error: message, rejected };
				if (rejected) {
					if (draft.operation === "input") {
						await admission.settle(draft.id);
					}
					localStorage.setItem(`${requestPrefix}${draft.id}`, JSON.stringify(outcome));
					if (clearedAt === editorRevision) {
						changeText(draft.text);
					}
				}
				update(outcome);
			} else if (!signal.aborted) {
				throw error;
			}
			return false;
		} finally {
			if (sending() === active) {
				setSending(undefined);
				if (!signal.aborted) {
					reconcile();
				}
			}
		}
	}

	return {
		ready: () => tree() !== undefined && progress() !== undefined,
		prepareIssue: () => (connection() === "offline" ? "Could not load the destination branch." : treeIssue()),
		entries,
		turns,
		before,
		progress,
		connection,
		snapshotMode,
		issue,
		tree,
		model,
		checkout,
		text,
		changeText,
		withdrawing,
		pending,
		reconcile,
		loadingHistory,
		sending: () => sending() !== undefined,
		sendingId: () => sending()?.id,
		send,
		refreshDetails,
		modelChanged() {
			setModel(undefined);
			return refreshDetails();
		},
		reconnect: () => wake?.(),
		forget(id: string) {
			localStorage.removeItem(`${requestPrefix}${id}`);
			setPending((previous) => previous.filter((draft) => draft.id !== id));
		},
		async older() {
			const cursor = before();
			if (cursor === null || loadingHistory()) {
				return;
			}
			setLoadingHistory(true);
			try {
				const page = await api<Page>(path(`/history?before=${cursor}`), { signal });
				batch(() => {
					merge([page]);
					setBefore(page.before);
				});
			} finally {
				setLoadingHistory(false);
			}
		},
		async withdraw(id: string) {
			const draft = pending().find((item) => item.id === id);
			if (draft?.receipt?.state !== "queued" || withdrawing().has(id)) {
				return;
			}
			setWithdrawing((previous) => new Set([...previous, id]));
			try {
				const receipt = await api<Prompt>(
					path(`/withdraw-prompt?${new URLSearchParams({ requestId: id })}`),
					{
						post: true,
						signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
					},
				);
				if (!signal.aborted && pending().includes(draft)) {
					update({ ...draft, receipt });
				}
			} finally {
				setWithdrawing((previous) => new Set([...previous].filter((request) => request !== id)));
				if (!signal.aborted) {
					reconcile();
				}
			}
		},
		stop: () => api(path("/stop"), { post: true, signal }),
	};
}

function restore(prefix: string) {
	const drafts = new Array<Tracked>();
	for (let i = 0; i < localStorage.length; i += 1) {
		const key = localStorage.key(i);
		if (key?.startsWith(prefix)) {
			const raw = localStorage.getItem(key);
			const saved = raw === null ? undefined : decodeDraft(raw, key.slice(prefix.length));
			if (saved) {
				drafts.push(saved);
			}
		}
	}
	return drafts.sort(bySubmission);
}

function bySubmission(a: Tracked, b: Tracked) {
	return (a.submittedAt ?? 0) - (b.submittedAt ?? 0) || a.id.localeCompare(b.id);
}

async function withWatchSlot(signal: AbortSignal, stream: () => Promise<void>) {
	// Web Locks share capacity across all tabs on this origin, including separate windows.
	for (let slot = 0; slot < 2 && !signal.aborted; slot += 1) {
		const streamed = await navigator.locks.request(
			`nest-watch:${slot}`,
			{ ifAvailable: true },
			async (lock) => {
				if (!lock || signal.aborted) {
					return false;
				}
				await stream();
				return true;
			},
		);
		if (streamed) {
			return true;
		}
	}
	return false;
}

function delaySnapshot(signal: AbortSignal) {
	return new Promise<void>((resolve) => {
		const done = () => {
			clearTimeout(timer);
			signal.removeEventListener("abort", done);
			resolve();
		};
		const timer = setTimeout(done, 1000);
		signal.addEventListener("abort", done, { once: true });
	});
}

function decodeDraft(raw: string, id: string): Tracked | undefined {
	try {
		const item: unknown = JSON.parse(raw);
		if (
			item &&
			typeof item === "object" &&
			"id" in item &&
			item.id === id &&
			"text" in item &&
			typeof item.text === "string" &&
			"operation" in item &&
			(item.operation === "input" || item.operation === "steer")
		) {
			const rejected = "rejected" in item && item.rejected === true;
			const error = rejected && "error" in item && typeof item.error === "string" ? item.error : undefined;
			const submittedAt =
				"submittedAt" in item && typeof item.submittedAt === "number" && Number.isFinite(item.submittedAt)
					? item.submittedAt
					: undefined;
			return { id, text: item.text, operation: item.operation, rejected, error, submittedAt };
		}
	} catch {
		/* Invalid browser storage is not a request. */
	}
	return undefined;
}
