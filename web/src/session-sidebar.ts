// Collect all configured installations into one sidebar without changing the selected chat.
import { createEffect, createMemo, createSignal, onCleanup, onMount, untrack } from "solid-js";
import type { sessionIndex } from "../../src/session-index.ts";
import { connectMachine, listMachines } from "./api.ts";
import type { Machine, MachineClient } from "./api.ts";

type Index = Awaited<ReturnType<typeof sessionIndex>>;
type Summary = Index["sessions"][number];
export type SessionRow = Omit<Summary, "id" | "members"> & {
	id: number;
	members: Array<number>;
	key: string;
	client: Pick<MachineClient, "id" | "label" | "scope" | "root">;
	online: boolean;
	cached?: true;
	finishedAt?: number;
};
const draftRowsKey = "nest:sidebar:draft-row:";
type MachineStatus = {
	machine: Machine;
	client?: MachineClient;
	index?: Index;
	receivedAt?: number;
	issue?: string;
};
export type Shelf = "working" | "snoozed" | "settled";
type SidebarSection = Shelf | "tree";
const refreshInterval = 2500;
const doneWindow = 10 * 60 * 1000;

export function sessionSidebar() {
	const [machines, setMachines] = createSignal<Array<MachineStatus>>([]);
	const [loadError, setLoadError] = createSignal("");
	const [shelfRevision, setShelfRevision] = createSignal(0);
	const [now, setNow] = createSignal(Date.now());
	const [draftRevision, setDraftRevision] = createSignal(0);
	const [localRevision, setLocalRevision] = createSignal(0);
	const controller = new AbortController();
	const inFlight = new Map<string, Promise<void>>();
	let timer: number | undefined;
	let scrollTop = 0;

	async function discover() {
		try {
			const definitions = await listMachines();
			if (controller.signal.aborted) {
				return;
			}
			setMachines(definitions.map((machine) => ({ machine })));
			setLoadError("");
			refresh();
		} catch {
			if (!controller.signal.aborted) {
				setLoadError("Could not load the configured Nest machines.");
			}
		}
	}

	function update(machine: Machine, change: Partial<MachineStatus>) {
		if (!controller.signal.aborted) {
			setMachines((all) =>
				all.map((state) => (state.machine.id === machine.id ? { ...state, ...change } : state)),
			);
		}
	}

	async function fetchIndex(state: MachineStatus) {
		const { machine } = state;
		try {
			const client = state.client ?? (await connectMachine(machine));
			if (!state.client) {
				update(machine, { client });
			}
			const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(3500)]);
			const index = await client.api<Index>("/sessions", { signal });
			update(machine, { index, receivedAt: Date.now(), issue: undefined });
		} catch (error) {
			update(machine, { issue: error instanceof Error ? error.message : "Machine unavailable" });
		}
	}

	function refresh(machine?: string) {
		setNow(Date.now());
		for (const state of machines()) {
			const { id } = state.machine;
			if ((!machine || id === machine) && !inFlight.has(id)) {
				const task = fetchIndex(state).finally(() => inFlight.delete(id));
				inFlight.set(id, task);
			}
		}
	}

	function schedule() {
		window.clearInterval(timer);
		if (!document.hidden) {
			refresh();
			timer = window.setInterval(refresh, refreshInterval);
		}
	}

	function syncLocal(event: StorageEvent) {
		if (
			event.storageArea === localStorage &&
			(!event.key || (event.key.startsWith("nest:") && event.key.includes(":sidebar:")))
		) {
			setLocalRevision((value) => value + 1);
		}
	}

	onMount(() => {
		void discover();
		schedule();
		document.addEventListener("visibilitychange", schedule);
		window.addEventListener("storage", syncLocal);
	});
	onCleanup(() => {
		controller.abort();
		window.clearInterval(timer);
		document.removeEventListener("visibilitychange", schedule);
		window.removeEventListener("storage", syncLocal);
	});

	const liveRows = createMemo(() => {
		const list = new Map<string, SessionRow>();
		for (const { client, index, receivedAt, issue } of machines()) {
			if (!client || !index || receivedAt === undefined) {
				continue;
			}
			for (const session of index.sessions) {
				const key = `${client.scope}:${session.id}`;
				const finishedAt = session.completion && receivedAt + Math.min(0, session.completion.at - index.now);
				list.set(key, { ...session, key, client, online: !issue, finishedAt });
			}
		}
		return list;
	});

	const draftKeys = createMemo(() => {
		draftRevision();
		return new Set(
			storageEntries(sessionStorage, ":draft:")
				.filter(([, text]) => text?.trim())
				.map(([key]) => key),
		);
	});
	const [cachedDraftRows, setCachedDraftRows] = createSignal(
		new Map(storageEntries(sessionStorage, draftRowsKey)),
	);
	createEffect(() => {
		const cached = untrack(cachedDraftRows);
		const next = new Map(cached);
		const keys = draftKeys();
		const withIndex = new Set(
			machines()
				.filter(({ index, issue, client }) => index && !issue && client)
				.map(({ machine }) => machine.id),
		);
		for (const [key, value] of next) {
			const row = restoreDraftRow(key, value);
			if (
				!row ||
				withIndex.has(row.client.id) ||
				!row.members.some((id) => keys.has(`${row.client.scope}:draft:${id}`))
			) {
				next.delete(key);
			}
		}
		for (const row of liveRows().values()) {
			const members = row.members.filter((id) => keys.has(`${row.client.scope}:draft:${id}`));
			if (members.length) {
				const values = new URLSearchParams({
					machine: row.client.id,
					scope: row.client.scope,
					home: String(row.client.root),
					id: String(row.id),
					members: members.join(","),
				});
				for (const field of ["title", "checkout", "project"] as const) {
					if (row[field] !== undefined) {
						values.set(field, row[field]);
					}
				}
				next.set(`${draftRowsKey}${row.key}`, values.toString());
			}
		}
		let changed = false;
		for (const key of cached.keys()) {
			if (!next.has(key)) {
				sessionStorage.removeItem(key);
				changed = true;
			}
		}
		for (const [key, value] of next) {
			if (value !== null && cached.get(key) !== value) {
				sessionStorage.setItem(key, value);
				changed = true;
			}
		}
		if (changed) {
			setCachedDraftRows(next);
		}
	});
	const rows = createMemo(() => {
		const list = new Map(liveRows());
		for (const [key, value] of cachedDraftRows()) {
			const row = restoreDraftRow(key, value);
			const status = row && machines().find(({ machine }) => machine.id === row.client.id);
			if (
				row &&
				status &&
				(!status.client || status.client.scope === row.client.scope) &&
				!list.has(row.key) &&
				draft(row) !== undefined
			) {
				list.set(row.key, { ...row, client: { ...row.client, label: status.machine.label } });
			}
		}
		return list;
	});
	const local = createMemo(() => {
		localRevision();
		return new Map(storageEntries(localStorage, ":sidebar:"));
	});

	function draft(row: SessionRow) {
		const keys = draftKeys();
		return row.members.find((id) => keys.has(`${row.client.scope}:draft:${id}`));
	}

	function readLocal(row: SessionRow, field: "snooze" | "seen") {
		return Number(local().get(`${row.client.scope}:sidebar:${field}:${row.id}`) ?? 0);
	}

	function writeLocal(row: SessionRow, field: "snooze" | "seen", value?: number) {
		const key = `${row.client.scope}:sidebar:${field}:${row.id}`;
		if (value === undefined) {
			localStorage.removeItem(key);
		} else {
			localStorage.setItem(key, String(value));
		}
		setLocalRevision((revision) => revision + 1);
	}

	function snoozedUntil(row: SessionRow) {
		const at = readLocal(row, "snooze");
		return at > now() ? at : undefined;
	}

	function done(row: SessionRow) {
		return (
			row.online &&
			row.activity === "idle" &&
			row.finishedAt !== undefined &&
			now() - row.finishedAt < doneWindow &&
			row.completion?.entry !== readLocal(row, "seen")
		);
	}

	const shelves = createMemo(() => {
		const groups: Record<Shelf | "active", Array<string>> = {
			active: [],
			working: [],
			snoozed: [],
			settled: [],
		};
		for (const row of [...rows().values()].sort(
			(a, b) => (b.finishedAt ?? 0) - (a.finishedAt ?? 0) || b.id - a.id,
		)) {
			if (draft(row) !== undefined) {
				groups.active.push(row.key);
				continue;
			}
			if (row.settled && row.activity === "idle") {
				groups.settled.push(row.key);
				continue;
			}
			const group = snoozedUntil(row) ? "snoozed" : row.activity !== "idle" ? "working" : "active";
			groups[group].push(row.key);
		}
		return groups;
	});

	return {
		machines,
		loadError,
		discover,
		refresh,
		isExpanded: (shelf: SidebarSection) => {
			shelfRevision();
			return sessionStorage.getItem(`nest:sidebar:collapsed:${shelf}`) !== "1";
		},
		setExpanded: (shelf: SidebarSection, expanded: boolean) => {
			const key = `nest:sidebar:collapsed:${shelf}`;
			if (expanded) {
				sessionStorage.removeItem(key);
			} else {
				sessionStorage.setItem(key, "1");
			}
			setShelfRevision((value) => value + 1);
		},
		rows,
		shelves,
		draft,
		done,
		snoozedUntil,
		scrollPosition: () => scrollTop,
		rememberScroll: (top: number) => {
			scrollTop = top;
		},
		draftChanged: () => setDraftRevision((value) => value + 1),
		snooze: (row: SessionRow, until?: number) => writeLocal(row, "snooze", until),
		seen: (row: SessionRow) => {
			if (row.completion) {
				writeLocal(row, "seen", row.completion.entry);
			}
		},
	};
}

export type SessionSidebar = ReturnType<typeof sessionSidebar>;

// Cache only the display and routing metadata for drafts, never an attachable client or transcripts.
function restoreDraftRow(key: string, raw: string | null): SessionRow | undefined {
	if (!raw || !key.startsWith(draftRowsKey)) {
		return;
	}
	const values = new URLSearchParams(raw);
	const id = Number(values.get("id"));
	const root = Number(values.get("home"));
	const machine = values.get("machine");
	const scope = values.get("scope");
	const members = values.get("members")?.split(",").map(Number);
	if (
		!machine ||
		!scope?.startsWith("nest:") ||
		key !== `${draftRowsKey}${scope}:${id}` ||
		!members?.length ||
		![root, id, ...members].every((number) => Number.isSafeInteger(number) && number > 0)
	) {
		return;
	}
	return {
		key: `${scope}:${id}`,
		client: { id: machine, label: machine, scope, root },
		id,
		members,
		project: values.get("project") ?? undefined,
		title: values.get("title") ?? undefined,
		checkout: values.get("checkout") ?? undefined,
		activity: "idle",
		settled: false,
		completion: undefined,
		online: false,
		cached: true,
	};
}

function storageEntries(storage: Storage, marker: string) {
	const entries: Array<[string, string | null]> = [];
	for (let index = 0; index < storage.length; index++) {
		const key = storage.key(index);
		if (key?.startsWith("nest:") && key.includes(marker)) {
			entries.push([key, storage.getItem(key)]);
		}
	}
	return entries;
}
