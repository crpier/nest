// Render one session list across machines; snoozing changes only browser presentation.
import BellOff from "lucide-solid/icons/bell-off";
import Check from "lucide-solid/icons/check";
import ChevronRight from "lucide-solid/icons/chevron-right";
import Clock3 from "lucide-solid/icons/clock-3";
import LayoutPanelLeft from "lucide-solid/icons/layout-panel-left";
import MessageSquare from "lucide-solid/icons/message-square";
import { createSignal, For, onCleanup, onMount, Show } from "solid-js";
import { useContextMenu } from "./context-menu.tsx";
import { destinationLink } from "./project-navigation.ts";
import type { SessionRow, SessionSidebar, Shelf } from "./session-sidebar.ts";

const groups = [
	["working", "Working"],
	["snoozed", "Snoozed"],
	["settled", "Settled"],
] as const satisfies ReadonlyArray<readonly [Shelf, string]>;

const snoozeOptions = [
	["For 1 hour", () => Date.now() + 60 * 60 * 1000, "sh"],
	[
		"Until tomorrow",
		() => {
			const tomorrow = new Date();
			tomorrow.setHours(9, 0, 0, 0);
			tomorrow.setDate(tomorrow.getDate() + 1);
			return tomorrow.getTime();
		},
		"sd",
	],
] as const;

export function SessionSidebarView(props: {
	index: SessionSidebar;
	selected?: string;
	open: (row: SessionRow) => void;
}) {
	const { index } = props;
	const context = useContextMenu();
	const [menu, setMenu] = createSignal<string>();
	let list!: HTMLDivElement;

	function focusRow(key: string) {
		const group = Object.entries(index.shelves()).find(([, keys]) => keys.includes(key))?.[0];
		const target =
			document.getElementById(`session:${key}`) ?? document.getElementById(`session-shelf-toggle-${group}`);
		if (!target) {
			return false;
		}
		target.focus();
		return document.activeElement === target;
	}

	onMount(() => {
		let tracked: { control: HTMLButtonElement; key?: string } | undefined;
		function track() {
			const control = document.activeElement?.closest<HTMLButtonElement>("button");
			tracked =
				control && list.contains(control)
					? {
							control,
							key: control.closest<HTMLElement>("[data-sidebar-session]")?.dataset.sidebarSession,
						}
					: undefined;
		}
		// Solid may reinsert the same node while sorting. A connected node can still have lost focus.
		const observer = new MutationObserver((records) => {
			const focus = tracked;
			if (
				!focus ||
				document.activeElement !== document.body ||
				!records.some(({ removedNodes }) => [...removedNodes].some((node) => node.contains(focus.control)))
			) {
				return;
			}
			tracked = undefined;
			const original = focus.control.isConnected
				? focus.control
				: focus.control.id
					? list.querySelector<HTMLButtonElement>(`#${CSS.escape(focus.control.id)}`)
					: undefined;
			if (original && !original.disabled && original.getClientRects().length) {
				original.focus();
				if (document.activeElement === original) {
					return;
				}
			}
			if (focus.key && focusRow(focus.key)) {
				return;
			}
			const next =
				list.querySelector<HTMLButtonElement>(".session-open[aria-current='page']:not(:disabled)") ??
				list.querySelector<HTMLButtonElement>(".session-open:not(:disabled), .shelf-toggle, .index-retry");
			next?.focus();
		});
		observer.observe(list, { childList: true, subtree: true });
		document.addEventListener("focusin", track);
		onCleanup(() => {
			observer.disconnect();
			document.removeEventListener("focusin", track);
		});
	});

	function snooze(row: SessionRow, until?: number) {
		index.snooze(row, until);
		setMenu(undefined);
		queueMicrotask(() => focusRow(row.key));
	}

	function dismissOptions(event: KeyboardEvent, key: string) {
		if (event.key === "Escape" && menu() === key) {
			event.stopPropagation();
			setMenu(undefined);
			document.getElementById(`snooze:${key}`)?.focus();
		}
	}

	const renderRows = (keys: () => Array<string>, label?: string) => (
		<ul class="session-rows" aria-label={label}>
			<For each={keys()}>
				{(key) => {
					const row = () => index.rows().get(key);
					return (
						<Show when={row()}>
							{(item) => {
								const snoozed = () => index.snoozedUntil(item());
								const hasDraft = () => index.draft(item()) !== undefined;
								const canSnooze = () => !hasDraft() && (!item().settled || item().activity !== "idle");
								const isHome = () => item().id === item().client.root;
								const title = () => item().title ?? (isHome() ? "Home" : `Session ${item().id}`);
								const project = () =>
									item()
										.project?.replace(/\/\.git$/, "")
										.split("/")
										.filter(Boolean)
										.at(-1) ?? "Default workspace";
								const done = () => index.done(item());
								const status = () =>
									!item().online
										? "Offline"
										: item().activity === "working"
											? "Working"
											: item().activity === "waiting"
												? "Waiting"
												: done()
													? "Done"
													: "";
								const controls = `session-controls:${key}`;
								function showContext(
									event: (MouseEvent | KeyboardEvent) & { currentTarget: HTMLButtonElement },
								) {
									context.open(event, `Session actions for ${title()}`, () => {
										if (item().cached) {
											return [];
										}
										const actions = [
											{
												label: "Open session",
												hint: "op",
												run: () => {
													if (!item().cached) {
														props.open(item());
													}
												},
											},
											{
												label: "Copy session link",
												hint: "cp",
												run: () => context.copy(destinationLink(item().client, item().id), "Session link"),
											},
										];
										if (snoozed()) {
											actions.push({
												label: "Unsnooze",
												hint: "un",
												run: () => {
													if (!item().cached && snoozed()) {
														snooze(item());
													}
												},
											});
										} else if (canSnooze()) {
											for (const [label, until, hint] of snoozeOptions) {
												actions.push({
													label: `Snooze ${label.toLowerCase()}`,
													hint,
													run: () => {
														if (!item().cached && canSnooze() && !snoozed()) {
															snooze(item(), until());
														}
													},
												});
											}
										}
										return actions;
									});
								}
								return (
									<li
										class="session-list-item"
										data-sidebar-session={key}
										classList={{ selected: props.selected === key }}
									>
										<div class="session-row">
											<button
												type="button"
												class="session-open"
												id={`session:${key}`}
												disabled={item().cached}
												onContextMenu={showContext}
												onKeyDown={showContext}
												aria-keyshortcuts="Shift+F10"
												aria-current={props.selected === key ? "page" : undefined}
												title={`${title()} · ${item().client.label} · ${item().checkout ?? "Default workspace"}`}
												onClick={() => {
													setMenu(undefined);
													props.open(item());
												}}
											>
												<Show when={isHome()} fallback={<MessageSquare size={15} />}>
													<LayoutPanelLeft size={15} />
												</Show>
												<span class="session-description">
													<strong>{title()}</strong>
													<small>
														{project()} · {item().client.label}
													</small>
												</span>
												<span class="session-badges">
													<Show when={hasDraft()}>
														<span class="session-badge" data-status="Draft">
															Draft
														</span>
													</Show>
													<Show when={status()}>
														{(label) => (
															<span class="session-badge" data-status={label()}>
																<Show when={label() === "Done"}>
																	<Check size={12} />
																</Show>
																{label()}
															</span>
														)}
													</Show>
												</span>
											</button>
											<Show when={!item().cached && (snoozed() || canSnooze())}>
												<button
													type="button"
													class="icon session-snooze"
													id={`snooze:${key}`}
													aria-label={`${snoozed() ? "Unsnooze" : "Snooze"} ${title()} · ${project()} · ${item().client.label}`}
													title={
														snoozed()
															? `Snoozed until ${new Date(snoozed() ?? 0).toLocaleString()}`
															: "Snooze session"
													}
													aria-expanded={!snoozed() ? menu() === key : undefined}
													aria-controls={menu() === key ? controls : undefined}
													onKeyDown={(event) => dismissOptions(event, key)}
													onClick={() =>
														snoozed() ? snooze(item()) : setMenu(menu() === key ? undefined : key)
													}
												>
													<Show when={snoozed()} fallback={<Clock3 size={15} />}>
														<BellOff size={15} />
													</Show>
												</button>
											</Show>
										</div>
										<Show when={!item().cached && menu() === key && canSnooze() && !snoozed()}>
											<div
												class="snooze-options"
												id={controls}
												onKeyDown={(event) => dismissOptions(event, key)}
											>
												<For each={snoozeOptions}>
													{([label, until]) => (
														<button type="button" class="text-button" onClick={() => snooze(item(), until())}>
															{label}
														</button>
													)}
												</For>
											</div>
										</Show>
									</li>
								);
							}}
						</Show>
					);
				}}
			</For>
		</ul>
	);

	return (
		<div ref={list}>
			{renderRows(() => index.shelves().active, "Active sessions")}
			<For each={groups}>
				{([group, label]) => {
					const keys = () => index.shelves()[group];
					const expanded = () => index.isExpanded(group);
					const content = `session-shelf-${group}`;
					return (
						<Show when={keys().length > 0}>
							<section class="session-shelf" aria-label={label}>
								<h2>
									<button
										type="button"
										class="shelf-toggle"
										id={`session-shelf-toggle-${group}`}
										aria-expanded={expanded()}
										aria-description={`${keys().length} ${keys().length === 1 ? "session" : "sessions"}${!expanded() && props.selected && keys().includes(props.selected) ? ", includes the open session" : ""}`}
										aria-controls={content}
										onClick={() => {
											setMenu(undefined);
											index.setExpanded(group, !expanded());
										}}
									>
										<ChevronRight size={13} aria-hidden="true" />
										<span>{label}</span>
										<Show when={!expanded() && !!props.selected && keys().includes(props.selected)}>
											<i title="Contains the open session" aria-hidden="true" />
										</Show>
										<span class="shelf-count" aria-hidden="true">
											{keys().length}
										</span>
									</button>
								</h2>
								<div id={content} hidden={!expanded()}>
									<Show when={expanded()}>{renderRows(keys)}</Show>
								</div>
							</section>
						</Show>
					);
				}}
			</For>
			<For each={index.machines().flatMap(({ machine, issue }) => (issue ? [machine.id] : []))}>
				{(id) => (
					<p class="session-empty">
						<span>
							{index.machines().find(({ machine }) => machine.id === id)?.machine.label} · Sessions
							unavailable
						</span>{" "}
						<button type="button" class="text-button index-retry" onClick={() => index.refresh(id)}>
							Retry
						</button>
					</p>
				)}
			</For>
		</div>
	);
}
