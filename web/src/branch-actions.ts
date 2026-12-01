import { createSignal, onCleanup, onMount } from "solid-js";
import { ApiError, definitelyRejected, endpoint } from "./api.ts";
import type { MachineClient, Model } from "./api.ts";
import type { branchAdmission } from "./admission.ts";

const kinds = ["switch-model", "compact-here", "compaction", "auto-name", "merge-back"] as const;
type Kind = (typeof kinds)[number];
export type BranchAction = { kind: "switch-model"; model: Model } | { kind: Exclude<Kind, "switch-model"> };
type Intent = BranchAction & { requestId: string; confirmed?: true };
type Receipt = {
	status: string;
	reason?: string;
	warning?: "uncompacted-context";
	title?: string;
	entry?: number;
	model?: Model;
};
type Record = {
	intent: Intent;
	phase: "checking" | "sending" | "cancelling" | "ready";
	receipt?: Receipt;
	issue?: string;
	retry?: true;
	external?: true;
};
type Conflict = { kind: "compaction" | "auto-name"; requestId: string };

export function branchActions(
	chat: number,
	{ scope, api }: MachineClient,
	connected: () => boolean,
	applied: (kind: Kind) => void,
	mode: "chat" | "picker",
	admission: ReturnType<typeof branchAdmission>,
) {
	const prefix = `${scope}:branch-action:${chat}:`;
	const owner = new AbortController();
	const [records, setRecords] = createSignal<Partial<{ [K in Kind]: Record }>>({});
	const [issue, setIssue] = createSignal("");
	const [conflict, setConflict] = createSignal<Conflict>();
	const [placing, setPlacing] = createSignal(false);
	const polling = new Set<Kind>();
	const unplaced = () =>
		(["switch-model", "compact-here"] as const).some((kind) => {
			const item = records()[kind];
			return item !== undefined && !item.receipt && !item.intent.confirmed;
		});

	onMount(() => {
		if (mode !== "chat") {
			return;
		}
		for (const kind of kinds) {
			sync(kind);
		}
		admission.onChange(() => {
			const holder = admission.holder();
			if (holder && ordered(holder.operation)) {
				sync(holder.operation);
			}
			for (const kind of ["switch-model", "compact-here"] as const) {
				const item = records()[kind];
				if (
					item?.phase === "ready" &&
					!item.receipt &&
					!item.intent.confirmed &&
					admission.holder()?.requestId !== item.intent.requestId
				) {
					void exchange(item, "recover");
				}
			}
		});
		window.addEventListener("storage", onStorage);
		const timer = window.setInterval(() => {
			if (!connected()) {
				return;
			}
			for (const kind of kinds) {
				const item = records()[kind];
				if (item?.phase === "ready" && active(item) && !polling.has(kind)) {
					polling.add(kind);
					void exchange(item, "poll").finally(() => polling.delete(kind));
				}
			}
		}, 1400);
		onCleanup(() => {
			window.removeEventListener("storage", onStorage);
			window.clearInterval(timer);
		});
	});
	onCleanup(() => owner.abort());

	function update(kind: Kind, record?: Record) {
		setRecords((previous) => ({ ...previous, [kind]: record }));
	}

	function onStorage(event: StorageEvent) {
		if (event.storageArea !== localStorage) {
			return;
		}
		for (const kind of kinds) {
			if (event.key === null || event.key === `${prefix}${kind}`) {
				sync(kind);
			}
		}
	}

	function sync(kind: Kind) {
		const intent = readIntent(`${prefix}${kind}`, kind);
		const holder = admission.holder();
		// The submitting tab can close after persisting acceptance but before releasing admission.
		if (intent?.confirmed && holder?.operation === kind && holder.requestId === intent.requestId) {
			void admission.settle(intent.requestId).catch(() => undefined);
		}
		const current = records()[kind];
		if (intent?.requestId === current?.intent.requestId) {
			if (intent?.confirmed && current?.phase === "ready" && !current.receipt && !current.intent.confirmed) {
				void exchange({ ...current, intent, retry: undefined }, "recover");
			}
			return;
		}
		if (intent) {
			void exchange({ intent, phase: "ready" }, "recover");
		} else if (!records()[kind]?.external) {
			update(kind);
		}
	}

	function canStart(kind: Kind) {
		const prior = records()[kind];
		return (
			connected() &&
			!placing() &&
			!(ordered(kind) && unplaced()) &&
			(!prior ||
				(kind === "switch-model" &&
					prior.phase === "ready" &&
					!!prior.receipt &&
					!active(prior) &&
					!prior.external))
		);
	}

	async function start(action: BranchAction) {
		if (!canStart(action.kind)) {
			return;
		}
		// A new switch can replace only the exact terminal receipt this tab observed.
		const replace = records()[action.kind]?.intent.requestId;
		setPlacing(true);
		setIssue("");
		setConflict(undefined);
		try {
			const key = `${prefix}${action.kind}`;
			const reservation = await navigator.locks.request(key, { signal: owner.signal }, async () => {
				const prior = readIntent(key, action.kind);
				if (prior && prior.requestId !== replace) {
					return { intent: prior, alreadySaved: true };
				}
				const intent = { ...action, requestId: crypto.randomUUID() };
				const persist = () => localStorage.setItem(key, JSON.stringify(intent));
				if (ordered(intent.kind)) {
					if (
						!(await admission.reserve(
							{ operation: intent.kind, requestId: intent.requestId },
							persist,
							owner.signal,
						))
					) {
						return undefined;
					}
				} else {
					persist();
				}
				return { intent, alreadySaved: false };
			});
			if (!reservation) {
				setIssue("Resolve the earlier prompt or ordered action first.");
				return;
			}
			if (owner.signal.aborted) {
				return;
			}
			await exchange(
				{ intent: reservation.intent, phase: "ready" },
				reservation.alreadySaved ? "recover" : "submit",
			);
		} catch (error) {
			if (!owner.signal.aborted) {
				setIssue(error instanceof Error ? error.message : "Could not save the action.");
			}
		} finally {
			setPlacing(false);
		}
	}

	async function exchange(record: Record, action: "submit" | "status" | "recover" | "cancel" | "poll") {
		const { intent } = record;
		const kind = intent.kind;
		const request: Record =
			action === "poll"
				? record
				: {
						...record,
						phase: action === "submit" ? "sending" : action === "cancel" ? "cancelling" : "checking",
						issue: undefined,
					};
		if (action !== "poll") {
			update(kind, request);
		}
		const read = action !== "submit" && action !== "cancel";
		const current = () => !owner.signal.aborted && records()[kind] === request;
		const savedIntent = () => readIntent(`${prefix}${kind}`, kind);
		try {
			if (
				action === "submit" &&
				ordered(kind) &&
				!savedIntent()?.confirmed &&
				!(await admission.reserve(
					{ operation: kind, requestId: intent.requestId },
					() => {
						if (readIntent(`${prefix}${kind}`, kind)?.requestId !== intent.requestId) {
							throw new Error("The saved action changed in another tab.");
						}
					},
					owner.signal,
				))
			) {
				if (current()) {
					update(kind, {
						...record,
						phase: "ready",
						issue: "Resolve the earlier prompt or ordered action first.",
					});
				}
				return;
			}
			if (action === "submit") {
				const latest = savedIntent();
				if (latest?.requestId !== intent.requestId) {
					throw new Error("The saved action changed in another tab.");
				}
				if (latest.confirmed) {
					if (current()) {
						await exchange({ ...record, intent: latest, retry: undefined }, "status");
					}
					return;
				}
			}
			const route = action === "cancel" ? `cancel-${kind}` : kind;
			const query = new URLSearchParams({ requestId: intent.requestId });
			const receipt = await api<Receipt>(endpoint(chat, `/${route}?${query}`), {
				post: !read,
				body: action === "submit" && intent.kind === "switch-model" ? intent.model : undefined,
				signal: AbortSignal.any([owner.signal, AbortSignal.timeout(read ? 5000 : 8000)]),
			});
			if (!record.receipt && !record.external && !intent.confirmed) {
				await publishConfirmation(intent).catch(() => undefined);
			}
			if (ordered(kind) && admission.holder()?.requestId === intent.requestId) {
				await admission.settle(intent.requestId);
			}
			if (current()) {
				update(kind, { intent, phase: "ready", receipt, external: record.external });
				if (
					receipt.status !== record.receipt?.status &&
					(receipt.status === "applied" || receipt.status === "named")
				) {
					applied(kind);
				}
			}
		} catch (error) {
			if (action === "submit" && definitelyRejected(error) && ordered(kind)) {
				await admission.settle(intent.requestId);
			}
			if (!current()) {
				return;
			}
			if (action === "submit" && definitelyRejected(error)) {
				const holder =
					error instanceof ApiError &&
					error.requestId &&
					((kind === "compaction" && error.code === "compaction_pending") ||
						(kind === "auto-name" && error.code === "title_pending"))
						? { kind, requestId: error.requestId }
						: undefined;
				if (holder) {
					setConflict(holder);
				}
				setIssue(
					holder
						? `An existing request is still active (${holder.requestId}).`
						: error instanceof ApiError && error.requestId
							? `${error.message} (request ${error.requestId})`
							: error instanceof Error
								? error.message
								: "Action rejected.",
				);
				await discard(intent).catch(() => {
					if (current()) {
						update(kind, { ...record, phase: "ready", issue: "Could not clear the saved action." });
					}
				});
				return;
			}
			const latest = savedIntent();
			const saved = latest?.requestId === intent.requestId ? latest : undefined;
			const confirmed = intent.confirmed || saved?.confirmed;
			const retry = !confirmed && !record.receipt && !record.external && saved ? true : undefined;
			const missing = read && !record.receipt && error instanceof ApiError && error.status === 404;
			let message = "Could not check the saved action.";
			if (action === "cancel") {
				message = "Cancellation not confirmed. Check status.";
			} else if (confirmed) {
				message = "Current status unavailable.";
			} else if (missing && record.external) {
				message = "The existing request is no longer available.";
			} else if (missing && retry) {
				message = "Nest has no receipt yet. Retry with the same request ID.";
			} else if (!read && retry) {
				message = "Delivery unconfirmed. Check status or retry the same request.";
			}
			const failed: Record = {
				...record,
				intent: { ...intent, confirmed },
				phase: "ready",
				issue: message,
				retry,
			};
			update(kind, failed);
			if (
				action === "recover" &&
				!record.receipt &&
				!record.external &&
				saved &&
				(confirmed || (ordered(kind) && admission.holder()?.requestId !== intent.requestId))
			) {
				// One read covers both confirmation during a lookup and a transient failure after reopening.
				void exchange(failed, "poll");
			}
		}
	}

	function publishConfirmation(intent: Intent) {
		const key = `${prefix}${intent.kind}`;
		return navigator.locks.request(key, () => {
			const saved = readIntent(key, intent.kind);
			if (saved?.requestId === intent.requestId && !saved.confirmed) {
				localStorage.setItem(key, JSON.stringify({ ...saved, confirmed: true }));
			}
		});
	}

	async function discard(intent: Intent) {
		const key = `${prefix}${intent.kind}`;
		await navigator.locks.request(key, { signal: owner.signal }, () => {
			if (readIntent(key, intent.kind)?.requestId === intent.requestId) {
				localStorage.removeItem(key);
			}
			sync(intent.kind);
		});
	}

	function act(record: Record, action: "submit" | "status" | "cancel") {
		if (!connected() || record.phase !== "ready" || records()[record.intent.kind] !== record) {
			return;
		}
		void exchange(record, action);
	}

	return {
		kinds,
		records,
		canStart,
		start,
		act,
		issue,
		conflict,
		inspectConflict() {
			const selected = conflict();
			if (!selected || !connected() || records()[selected.kind]) {
				return;
			}
			setConflict(undefined);
			setIssue("");
			void exchange({ intent: selected, phase: "ready", external: true }, "status");
		},
		placing,
		unplaced,
		forget: (record: Record) => {
			if (record.phase === "ready" && (record.receipt || record.external) && !active(record)) {
				if (record.external) {
					update(record.intent.kind);
					return;
				}
				void discard(record.intent).catch(() => {
					if (!owner.signal.aborted) {
						setIssue("Could not clear the saved action.");
					}
				});
			}
		},
	};
}

function ordered(kind: Kind | "input" | "claude-code"): kind is "switch-model" | "compact-here" {
	return kind === "switch-model" || kind === "compact-here";
}

function active(record: Record) {
	return record.receipt?.status === "queued" || record.receipt?.status === "running";
}

function readIntent(key: string, expected: Kind): Intent | undefined {
	try {
		const value: unknown = JSON.parse(localStorage.getItem(key) ?? "null");
		if (
			!value ||
			typeof value !== "object" ||
			!("kind" in value) ||
			value.kind !== expected ||
			!("requestId" in value) ||
			typeof value.requestId !== "string"
		) {
			return undefined;
		}
		const { requestId } = value;
		const confirmed = "confirmed" in value && value.confirmed === true ? true : undefined;
		if (expected !== "switch-model") {
			return { kind: expected, requestId, confirmed };
		}
		const model = "model" in value ? value.model : undefined;
		if (
			model &&
			typeof model === "object" &&
			"provider" in model &&
			"modelId" in model &&
			typeof model.provider === "string" &&
			typeof model.modelId === "string"
		) {
			return {
				kind: expected,
				requestId,
				confirmed,
				model: { provider: model.provider, modelId: model.modelId },
			};
		}
	} catch {
		/* Browser storage is not a trusted request. */
	}
	return undefined;
}
