import ArrowDown from "lucide-solid/icons/arrow-down";
import ArrowUp from "lucide-solid/icons/arrow-up";
import ChevronDown from "lucide-solid/icons/chevron-down";
import ChevronRight from "lucide-solid/icons/chevron-right";
import CircleDot from "lucide-solid/icons/circle-dot";
import FolderGit2 from "lucide-solid/icons/folder-git-2";
import Ellipsis from "lucide-solid/icons/ellipsis";
import GitBranch from "lucide-solid/icons/git-branch";
import PanelLeft from "lucide-solid/icons/panel-left";
import Plus from "lucide-solid/icons/plus";
import Radio from "lucide-solid/icons/radio";
import Square from "lucide-solid/icons/square";
import Waypoints from "lucide-solid/icons/waypoints";
import X from "lucide-solid/icons/x";
import {
	batch,
	createEffect,
	createMemo,
	createRoot,
	createSignal,
	For,
	getOwner,
	onCleanup,
	onMount,
	Show,
	untrack,
} from "solid-js";
import { render } from "solid-js/web";
import type { Draft, MachineClient } from "./api.ts";
import { openConversation } from "./conversation.ts";
import { ContextMenus, useContextMenu } from "./context-menu.tsx";
import { branchForks } from "./forks.ts";
import { branchActions } from "./branch-actions.ts";
import { branchAdmission } from "./admission.ts";
import { BranchPanel } from "./branch-panel.tsx";
import { backgroundRecovery, BackgroundWork } from "./background-work.tsx";
import { CheckoutPanel } from "./checkout-panel.tsx";
import { ClaudeHandoff } from "./claude-handoff.tsx";
import type { SettlementBlocker } from "./checkout-panel.tsx";
import { ForkStatus } from "./fork-status.tsx";
import { ProjectPicker } from "./project-picker.tsx";
import { destinationLink, machineFromUrl, projectNavigation, pushDestination } from "./project-navigation.ts";
import type { ProjectChat } from "./project-navigation.ts";
import { sessionSidebar } from "./session-sidebar.ts";
import type { SessionRow, SessionSidebar } from "./session-sidebar.ts";
import { SessionSidebarView } from "./session-sidebar-view.tsx";
import { useVimNavigation, VimHelpButton, VimNavigation } from "./vim-navigation.tsx";
import { Timeline } from "./timeline.tsx";
import { PromptReceipts } from "./prompt-receipts.tsx";
import "./style.css";

function layoutState() {
	const media = matchMedia("(max-width: 720px)");
	const [mobile, setMobile] = createSignal(media.matches);
	const [rail, setRail] = createSignal(!mobile());
	const [projectFocus, setProjectFocus] = createSignal(0);
	const resized = () => {
		setMobile(media.matches);
		setRail(!media.matches);
	};
	media.addEventListener("change", resized);
	onCleanup(() => media.removeEventListener("change", resized));
	return { mobile, rail, setRail, projectFocus, requestFocus: () => setProjectFocus((value) => value + 1) };
}

function App(props: {
	client: MachineClient;
	index: SessionSidebar;
	switchMachine: (row: SessionRow) => void;
	layout: ReturnType<typeof layoutState>;
}) {
	const navigation = projectNavigation(props.client);
	const workRecovery = backgroundRecovery();
	const requestedChat = () => {
		const selected = navigation.chat();
		return selected === "select" ? props.client.root : selected;
	};
	const { mobile, rail, setRail, projectFocus, requestFocus } = props.layout;
	const [projectDialog, setProjectDialog] = createSignal<{ checkout: string }>();
	const dismissOnBack = () => setProjectDialog(undefined);
	window.addEventListener("popstate", dismissOnBack);
	onCleanup(() => window.removeEventListener("popstate", dismissOnBack));

	function focusWorkspace() {
		if (mobile()) {
			setRail(false);
		}
		requestFocus();
	}

	function open(id: number, project: string) {
		navigation.openListed(id, project);
		focusWorkspace();
	}

	function openSession(row: SessionRow) {
		if (row.client.id !== props.client.id) {
			props.switchMachine(row);
			return;
		}
		props.index.seen(row);
		navigation.openListed(props.index.draft(row) ?? row.id, row.checkout ?? "");
		focusWorkspace();
	}

	async function select(checkout: string, operation: "list" | "create" | "recover") {
		if (await navigation.select(checkout, operation)) {
			props.index.refresh(props.client.id);
			setProjectDialog(undefined);
			if (mobile()) {
				setRail(operation === "list");
			}
			requestFocus();
		}
	}

	return (
		<>
			<Show when={navigation.chat() === "select" ? "picker" : "chat"} keyed>
				{(mode) => (
					<Workspace
						chat={requestedChat()}
						client={props.client}
						index={props.index}
						workRecovery={workRecovery}
						openSession={openSession}
						picking={mode === "picker"}
						open={open}
						rail={rail()}
						mobile={mobile()}
						toggleRail={() => setRail(!rail())}
						project={navigation.project()}
						sessions={navigation.sessions()}
						listIssue={navigation.listIssue()}
						projectFocus={projectFocus()}
						refreshProjects={() => {
							navigation.refreshProjects();
							props.index.refresh(props.client.id);
						}}
						onProject={(checkout) => {
							navigation.openPicker();
							setProjectDialog({ checkout });
						}}
					/>
				)}
			</Show>
			<Show when={projectDialog()}>
				{(dialog) => (
					<ProjectPicker
						machine={props.client.label}
						checkout={dialog().checkout}
						busy={navigation.busy()}
						error={navigation.error()}
						recoverCheckout={navigation.creation()?.checkout}
						recoverRequest={navigation.creation()?.requestId}
						close={() => {
							navigation.cancelAction();
							setProjectDialog(undefined);
						}}
						select={(checkout, operation) => void select(checkout, operation)}
					/>
				)}
			</Show>
		</>
	);
}

function Workspace(props: {
	chat: number;
	client: MachineClient;
	index: SessionSidebar;
	workRecovery: ReturnType<typeof backgroundRecovery>;
	openSession: (row: SessionRow) => void;
	picking: boolean;
	open: (id: number, project: string) => void;
	rail: boolean;
	mobile: boolean;
	toggleRail: () => void;
	project: string;
	sessions: Array<ProjectChat>;
	listIssue: string;
	projectFocus: number;
	refreshProjects: () => void;
	onProject: (checkout: string) => void;
}) {
	const mode = props.picking ? "picker" : "chat";
	const context = useContextMenu();
	const vim = useVimNavigation();
	const owner = getOwner();
	function loadBranch(chat: number) {
		return createRoot((dispose) => {
			const admission = branchAdmission(props.client.scope, chat, mode);
			const conversation = openConversation(chat, props.client, mode, admission, props.index.draftChanged);
			const forks = branchForks(
				chat,
				props.client,
				(id) => {
					if (props.chat === chat) {
						navigate(id);
					}
				},
				mode,
			);
			const commands = branchActions(
				chat,
				props.client,
				() => conversation.connection() === "connected" && props.chat === chat,
				(kind) => {
					if (kind === "switch-model") {
						void conversation.modelChanged();
					}
					if (kind === "auto-name") {
						void conversation.refreshDetails();
						props.refreshProjects();
					}
				},
				mode,
				admission,
			);
			const [claudeBusy, setClaudeBusy] = createSignal(false);
			return {
				chat,
				client: props.client,
				conversation,
				admission,
				forks,
				commands,
				claudeBusy,
				setClaudeBusy,
				dispose,
			};
		}, owner);
	}
	const [active, setActive] = createSignal(loadBranch(props.chat));
	const [preparing, setPreparing] = createSignal<ReturnType<typeof loadBranch>>();
	const conversation = () => active().conversation;
	const admission = () => active().admission;
	const forks = () => active().forks;
	const commands = () => active().commands;
	const switching = () => active().chat !== props.chat;
	const shownProject = createMemo<string>(
		(previous = "") => (switching() ? previous : props.project) || conversation().checkout() || "",
	);
	const text = () => conversation().text();
	const changeText = (value: string) => {
		if (!switching()) {
			conversation().changeText(value);
		}
	};
	onCleanup(() => active().dispose());
	const [following, setFollowing] = createSignal(true);
	const [notice, setNotice] = createSignal("");
	const [branchPanel, setBranchPanel] = createSignal<"actions" | "model">();
	const [checkoutPanel, setCheckoutPanel] = createSignal<number>();
	const [revealJob, setRevealJob] = createSignal<SettlementBlocker>();
	const [noticesExpanded, setNoticesExpanded] = createSignal(false);
	const receipts = createMemo(() =>
		conversation()
			.pending()
			.filter(({ receipt, error }) => receipt?.state !== "running" || !!error),
	);
	const receiptStatus = createMemo(() => {
		const items = receipts();
		const latest = items.at(-1);
		if (!latest) {
			return { summary: "", detail: "", attention: false };
		}
		const count = `${items.length} ${items.length === 1 ? "receipt" : "receipts"}`;
		const outcome = latest.rejected
			? "Prompt rejected"
			: latest.error
				? "Status needs attention"
				: (latest.receipt?.state ??
					(conversation().sendingId() === latest.id ? "Sending…" : "Checking delivery…"));
		return {
			summary: `${count} · ${outcome}`,
			detail: latest.error ?? latest.receipt?.reason ?? "",
			attention: !!(latest.error || latest.rejected),
		};
	});
	const forkMessage = () => {
		const error = forks().error();
		if (error) {
			return error;
		}
		switch (forks().receipt()?.status) {
			case "forked":
				return "Fork ready";
			case "cancelled":
				return "Fork cancelled";
			case "queued":
				return "Fork queued";
			default:
				return forks().intent() ? "Checking fork…" : forks().hasSaved() ? "Saved fork available" : "";
		}
	};
	const hasNotices = () => !!(notice() || forkMessage() || receipts().length || placementMessage());
	let scroll!: HTMLElement;
	let editor!: HTMLTextAreaElement;
	let stream!: HTMLDivElement;
	let railClose!: HTMLButtonElement;
	let sidebar!: HTMLElement;
	let sidebarScroll!: HTMLDivElement;
	let railToggle!: HTMLButtonElement;
	let branchPanelTrigger: HTMLButtonElement | undefined;
	let checkoutTrigger: HTMLButtonElement | undefined;
	function closeCheckout() {
		setCheckoutPanel(undefined);
		checkoutTrigger?.focus({ preventScroll: true });
	}
	function openBranchPanel(event: { currentTarget: HTMLButtonElement }) {
		openPanel("actions", event.currentTarget);
	}
	function openPanel(panel: "actions" | "model", trigger: HTMLButtonElement) {
		branchPanelTrigger = trigger;
		void conversation().refreshDetails();
		setBranchPanel(panel);
	}
	function closeBranchPanel() {
		setBranchPanel(undefined);
		if (document.activeElement === document.body) {
			branchPanelTrigger?.focus();
		}
		branchPanelTrigger = undefined;
	}
	// Prepare the destination without replacing the visible workspace. Only the latest selection may attach.
	createEffect(() => {
		const chat = props.chat;
		const previous = untrack(active);
		if (untrack(revealJob)?.branch !== chat) {
			setRevealJob(undefined);
		}
		if (chat === previous.chat) {
			return;
		}
		context.close();
		setBranchPanel(undefined);
		setCheckoutPanel(undefined);
		const next = loadBranch(chat);
		setPreparing(next);
		let attached = false;
		onCleanup(() => {
			if (!attached) {
				setPreparing(undefined);
				next.dispose();
			}
		});
		createEffect(() => {
			if (attached || !next.conversation.ready()) {
				return;
			}
			attached = true;
			batch(() => {
				setActive(next);
				setPreparing(undefined);
				setNotice("");
				setNoticesExpanded(false);
				setFollowing(true);
			});
			previous.dispose();
			untrack(() => {
				keepLatest();
				if (document.activeElement === document.body && !drawer() && !vim.enabled()) {
					editor?.focus({ preventScroll: true });
				}
			});
		});
	});
	const drawer = () => props.mobile && props.rail;
	let hadDrawer = false;
	createEffect((previous = 0) => {
		const revision = props.projectFocus;
		if (revision !== previous) {
			queueMicrotask(() => {
				const target = drawer() ? railClose : props.picking || vim.enabled() ? railToggle : editor;
				if (
					!vim.enabled() ||
					document.activeElement === document.body ||
					document.activeElement?.closest("[inert]")
				) {
					target?.focus();
				}
			});
		}
		return revision;
	});
	createEffect(() => {
		if (drawer()) {
			railClose.focus();
		} else if (hadDrawer && props.mobile) {
			railToggle.focus();
		}
		hadDrawer = drawer();
	});
	let animation = 0;
	const selected = () => active().chat;
	const navigate = (id: number) => props.open(id, shownProject());
	const root = () => conversation().tree()?.root;
	const selectedSession = () => (props.picking ? undefined : `${props.client.scope}:${root() ?? selected()}`);
	const treeExpanded = () => props.index.isExpanded("tree");
	const title = () =>
		conversation().tree()?.title ??
		props.sessions.find(({ id }) => id === root())?.title ??
		(root() === props.client.root ? "Home" : `Session ${root() ?? selected()}`);
	const branchTitles = createMemo(
		() =>
			new Map<number, string | undefined>(
				conversation()
					.tree()
					?.branches.map(({ id, title }) => [id, title]),
			),
	);
	const branchTitle = (branch: number) => branchTitles().get(branch);
	const branchLabel = (branch: number) => branchTitle(branch) ?? `Branch ${branch}`;
	function branchContext(
		event: (MouseEvent | KeyboardEvent) & { currentTarget: HTMLButtonElement },
		id: number,
		label: string,
		kind: "branch" | "thread",
	) {
		const trigger = event.currentTarget;
		context.open(event, `Actions for ${label}`, () => {
			if (switching()) {
				return [];
			}
			const actions = [
				{
					label: `Copy ${kind} link`,
					hint: "cp",
					run: () =>
						context.copy(
							destinationLink(props.client, id),
							kind === "branch" ? "Branch link" : "Thread link",
						),
				},
			];
			if (id !== selected()) {
				actions.unshift({ label: `Open ${kind}`, hint: "op", run: () => navigate(id) });
			} else if (connected()) {
				actions.push({
					label: "Branch actions…",
					hint: "ba",
					run: () => {
						if (selected() === id && connected()) {
							openPanel("actions", trigger);
						}
					},
				});
			}
			return actions;
		});
	}
	const branch = () =>
		selected() === root() || selected() === props.client.root
			? "Main thread"
			: conversation()
						.tree()
						?.delegates?.some(({ id }) => id === selected())
				? `Delegate ${selected()}`
				: (branchTitle(selected()) ?? `Branch ${selected()}`);
	const modelLabel = () =>
		conversation().model()?.modelId ??
		(conversation().model() === null ? "No active model" : "Model not verified");
	const busy = () => conversation().progress()?.busy ?? false;
	const connected = () => !switching() && conversation().connection() === "connected";
	const canManageBranch = createMemo(() => connected() && !conversation().sending());
	const placementMessage = () =>
		admission().holder()?.operation === "input"
			? "Confirm delivery of the earlier prompt before sending another follow-up or ordered action."
			: admission().holder() || commands().unplaced()
				? "Check the saved ordered action before sending a later prompt."
				: "";
	const workspaceVerified = () => connected() && conversation().checkout() !== undefined;
	const canSend = () =>
		workspaceVerified() && !admission().holder() && !commands().unplaced() && !active().claudeBusy();

	const completed = createMemo(
		() =>
			new Set(
				conversation()
					.turns()
					.map(({ last }) => last),
			),
	);
	const hasContent = createMemo(() =>
		conversation()
			.entries()
			.some(({ model, claudeCode }) => model.length > 0 || claudeCode !== undefined),
	);
	function keepLatest() {
		if (following() && scroll) {
			cancelAnimationFrame(animation);
			animation = requestAnimationFrame(() => {
				if (following()) {
					scroll.scrollTop = scroll.scrollHeight;
				}
			});
		}
	}
	createEffect(keepLatest);
	onMount(() => {
		sidebarScroll.scrollTop = props.index.scrollPosition();
		if (!scroll || !stream) {
			return;
		}
		const observer = new ResizeObserver(keepLatest);
		observer.observe(scroll);
		observer.observe(stream);
		onCleanup(() => observer.disconnect());
	});
	const drawerKeys = (event: KeyboardEvent) => {
		if (!drawer()) {
			return;
		}
		if (event.key === "Escape" && !document.querySelector("dialog[open]")) {
			event.preventDefault();
			props.toggleRail();
		} else if (event.key === "Tab" && sidebar.contains(document.activeElement)) {
			const controls = [...sidebar.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")].filter(
				(button) => button.getClientRects().length > 0,
			);
			const first = controls[0];
			const last = controls.at(-1);
			const destination =
				event.shiftKey && document.activeElement === first
					? last
					: !event.shiftKey && document.activeElement === last
						? first
						: undefined;
			if (destination !== undefined) {
				event.preventDefault();
				destination.focus();
			}
		}
	};
	window.addEventListener("keydown", drawerKeys);
	onCleanup(() => {
		cancelAnimationFrame(animation);
		window.removeEventListener("keydown", drawerKeys);
	});

	async function action(run: () => Promise<object | void>) {
		if (switching()) {
			return;
		}
		const target = active();
		setNotice("");
		try {
			await run();
		} catch (error) {
			if (target === active() && !switching()) {
				setNotice(error instanceof Error ? error.message : "Request did not finish");
			}
		}
	}

	async function send(operation: Draft["operation"]) {
		const value = text().trim();
		if (!(operation === "steer" ? workspaceVerified() : canSend()) || !value || conversation().sending()) {
			return;
		}
		const draft = { id: crypto.randomUUID(), text: value, operation };
		setFollowing(true);
		await action(() =>
			conversation()
				.send(draft)
				.then(() => undefined),
		);
	}

	async function older() {
		if (switching()) {
			return;
		}
		const source = active();
		const height = scroll.scrollHeight;
		const top = scroll.scrollTop;
		setFollowing(false);
		await action(() => source.conversation.older());
		if (source === active()) {
			scroll.scrollTop = top + Math.max(0, scroll.scrollHeight - height);
		}
	}

	function retryBranch() {
		const target = preparing()?.conversation;
		if (target?.connection() === "offline") {
			target.reconnect();
		} else {
			void target?.refreshDetails();
		}
	}

	const forkDisabled = () => !connected() || forks().working() || forks().intent() !== undefined;
	const fork = (point: number | "start" | "tip") => {
		if (!forkDisabled()) {
			void forks().request(point);
		}
	};
	const status = createMemo(() => {
		const frame = conversation().progress();
		if (!frame || !hasContent()) {
			return "";
		}
		if (frame.busy) {
			return frame.compacting ? "Compacting context" : "Nest is working";
		}
		if (frame.phase === "failed") {
			return "Turn failed";
		}
		if (frame.phase === "stopped") {
			return "Turn stopped";
		}
		return conversation().turns().length ? "Answer ready" : "";
	});

	return (
		<div
			class="shell"
			data-vim-view={`${props.client.scope}:${props.chat}:${active().chat}`}
			classList={{ "rail-open": props.rail }}
		>
			<Show when={props.rail}>
				<button
					type="button"
					class="scrim"
					tabindex={-1}
					aria-hidden="true"
					aria-label="Close sidebar"
					onClick={props.toggleRail}
				/>
			</Show>
			<aside class="rail" ref={sidebar} inert={!props.rail} aria-label="Workspace navigation">
				<div class="brand">
					<span class="mark">
						<Waypoints size={19} />
					</span>
					<span>
						Nest<small>LOCAL WORKSPACE</small>
					</span>
					<button
						type="button"
						class="icon rail-close"
						ref={railClose}
						aria-label="Close sidebar"
						onClick={props.toggleRail}
					>
						<PanelLeft size={17} />
					</button>
					<VimHelpButton />
				</div>
				<button
					type="button"
					class="project-button"
					data-vim-hint="pr"
					title={`Open or create a project session · ${props.client.label}`}
					onClick={() => props.onProject(shownProject())}
				>
					<FolderGit2 size={17} />
					<span>{shownProject().split("/").filter(Boolean).at(-1) ?? "Open project"}</span>
					<Plus size={16} />
				</button>
				<div
					class="nav-scroll"
					tabindex={-1}
					aria-label="Sessions and branches"
					ref={sidebarScroll}
					onScroll={(event) => props.index.rememberScroll(event.currentTarget.scrollTop)}
				>
					<SessionSidebarView index={props.index} selected={selectedSession()} open={props.openSession} />
					<Show when={!props.picking}>
						<div class="session-heading">
							<h2>
								<button
									type="button"
									class="shelf-toggle"
									aria-controls="selected-session-tree"
									aria-expanded={treeExpanded()}
									onClick={() => props.index.setExpanded("tree", !treeExpanded())}
								>
									<ChevronRight size={13} aria-hidden="true" />
									<span>Session tree</span>
								</button>
							</h2>
							<button
								type="button"
								class="icon"
								aria-label="Fork from session start"
								title="Fork from session start"
								disabled={!conversation().tree()?.start || forkDisabled()}
								onClick={() => fork("start")}
							>
								<Plus size={15} />
							</button>
						</div>
						<div id="selected-session-tree" hidden={!treeExpanded()}>
							<Show when={root()}>
								{(id) => (
									<button
										type="button"
										class="nav-item"
										classList={{ selected: selected() === id() }}
										aria-current={selected() === id() ? "page" : undefined}
										aria-keyshortcuts="Shift+F10"
										onContextMenu={(event) => branchContext(event, id(), "Main thread", "thread")}
										onKeyDown={(event) => branchContext(event, id(), "Main thread", "thread")}
										onClick={() => navigate(id())}
									>
										<GitBranch size={16} />
										<span>Main thread</span>
									</button>
								)}
							</Show>
							<For
								each={conversation()
									.tree()
									?.branches.map(({ id }) => id)}
							>
								{(id) => (
									<button
										type="button"
										class="nav-item child"
										classList={{ selected: selected() === id }}
										aria-current={selected() === id ? "page" : undefined}
										aria-keyshortcuts="Shift+F10"
										onContextMenu={(event) => branchContext(event, id, branchLabel(id), "branch")}
										onKeyDown={(event) => branchContext(event, id, branchLabel(id), "branch")}
										onClick={() => navigate(id)}
									>
										<GitBranch size={15} />
										<span title={branchTitle(id)}>{branchLabel(id)}</span>
									</button>
								)}
							</For>
							<For
								each={conversation()
									.tree()
									?.delegates?.map(({ id }) => id)}
							>
								{(id) => (
									<button
										type="button"
										class="nav-item child"
										classList={{ selected: selected() === id }}
										aria-current={selected() === id ? "page" : undefined}
										aria-keyshortcuts="Shift+F10"
										onContextMenu={(event) => branchContext(event, id, `Delegate ${id}`, "thread")}
										onKeyDown={(event) => branchContext(event, id, `Delegate ${id}`, "thread")}
										onClick={() => navigate(id)}
									>
										<Waypoints size={15} />
										<span>Delegate {id}</span>
									</button>
								)}
							</For>
						</div>
					</Show>
				</div>
				<div class="rail-footer">
					<Radio size={16} />
					<span>
						{props.client.label}
						<small>
							{props.index.machines().length}{" "}
							{props.index.machines().length === 1 ? "configured machine" : "configured machines"}
						</small>
					</span>
				</div>
			</aside>
			<main class="main" inert={drawer()}>
				<header class="top">
					<button
						type="button"
						class="icon"
						aria-label={props.rail ? "Hide sidebar" : "Show sidebar"}
						data-vim-rail-toggle
						data-vim-hint="sb"
						aria-expanded={props.rail}
						ref={railToggle}
						onClick={props.toggleRail}
					>
						<PanelLeft size={18} />
					</button>
					<VimHelpButton />
					<span class="top-divider" />
					<div class="crumbs">
						<Show when={!props.picking} fallback={<strong>Choose a session</strong>}>
							<strong>{title()}</strong>
							<ChevronRight size={14} />
							<span title={branchTitle(selected())}>{branch()}</span>
						</Show>
					</div>
					<Show when={!props.picking}>
						<span class="connection" classList={{ online: connected() }} title={conversation().issue()}>
							<i />
							{switching()
								? "Switching branch…"
								: connected()
									? conversation().snapshotMode()
										? "Connected · periodic updates"
										: "Connected"
									: conversation().connection() === "connecting"
										? "Connecting"
										: "Reconnecting"}
						</span>
						<button
							type="button"
							class="icon branch-actions-trigger"
							aria-label="Branch actions"
							data-vim-hint="ba"
							title="Branch actions"
							aria-haspopup="dialog"
							disabled={switching()}
							onClick={openBranchPanel}
						>
							<Ellipsis size={19} />
						</button>
					</Show>
				</header>
				<Show when={branchPanel()}>
					<BranchPanel
						api={props.client.api}
						chat={selected()}
						activeModel={conversation().model()}
						modelOnly={branchPanel() === "model"}
						refreshModel={() => void conversation().refreshDetails()}
						title={conversation().tree()?.title}
						branchTitle={branchTitle(selected())}
						refreshBranchTitle={() => conversation().refreshDetails()}
						canManage={canManageBranch()}
						orderedBlocked={!!admission().holder()}
						canFork={!forkDisabled()}
						hasForkParent={
							conversation()
								.tree()
								?.branches.some(({ id }) => id === selected()) ?? false
						}
						commands={commands()}
						fork={(model) => void forks().request("tip", model)}
						refreshTitle={() => {
							void conversation().refreshDetails();
							props.refreshProjects();
						}}
						close={closeBranchPanel}
					/>
				</Show>
				<Show when={props.listIssue}>
					<div class="banner" role="status">
						{props.listIssue}
					</div>
				</Show>
				<Show
					when={!props.picking}
					fallback={
						<div class="stream project-landing">
							<FolderGit2 size={26} />
							<h1>Choose a session</h1>
							<p>{props.project || "Open a Git checkout to get started."}</p>
							<button type="button" class="secondary" onClick={() => props.onProject(shownProject())}>
								Open project or create session
							</button>
						</div>
					}
				>
					<div class="checkout-line" title={conversation().checkout() ?? undefined}>
						<FolderGit2 size={14} />
						<Show
							when={conversation().checkout()}
							fallback={
								<span>
									{conversation().checkout() === null
										? "Installation default workspace"
										: "Workspace not verified"}
								</span>
							}
						>
							{(path) => (
								<button
									type="button"
									class="checkout-trigger text-button"
									ref={(button) => {
										checkoutTrigger = button;
									}}
									aria-label={`Checkout details: ${path()}`}
									data-vim-hint="co"
									aria-haspopup="dialog"
									disabled={!connected() || !root()}
									onClick={() => setCheckoutPanel(root())}
								>
									<span>{path()}</span>
									<ChevronRight size={13} aria-hidden="true" />
								</button>
							)}
						</Show>
						<Show when={!switching() && active().chat} keyed>
							{(chat) => (
								<BackgroundWork
									chat={chat}
									api={props.client.api}
									recovery={props.workRecovery}
									revealJob={() => (revealJob()?.branch === chat ? revealJob()?.job : undefined)}
									clearReveal={() => setRevealJob(undefined)}
									returnToSettlement={() => setCheckoutPanel(root())}
									connected={connected()}
									delegate={
										conversation()
											.tree()
											?.delegates?.some(({ id }) => id === chat) ?? false
									}
								/>
							)}
						</Show>
						<Show when={connected() && conversation().checkout() === undefined}>
							<button type="button" class="text-button" onClick={() => void conversation().refreshDetails()}>
								Check workspace
							</button>
						</Show>
					</div>
					<Show when={checkoutPanel()} keyed>
						{(session) => (
							<CheckoutPanel
								client={props.client}
								session={session}
								connected={connected()}
								settled={props.index.rows().get(`${props.client.scope}:${session}`)?.settled ?? false}
								close={closeCheckout}
								openHolder={(holder, checkout) => {
									closeCheckout();
									props.open(holder, checkout);
								}}
								openJob={(blocker) => {
									closeCheckout();
									setRevealJob(blocker);
									if (blocker.branch !== selected()) {
										navigate(blocker.branch);
									}
								}}
								refreshSessions={() => props.index.refresh(props.client.id)}
							/>
						)}
					</Show>
					<div class="sr-only" role="status">
						{status()}
					</div>
					<Show when={switching() && preparing()?.conversation.prepareIssue()}>
						{(issue) => (
							<div class="banner branch-recovery" role="status">
								{issue()}
								<button type="button" class="text-button" onClick={retryBranch}>
									Retry branch
								</button>
								<button type="button" class="text-button" onClick={() => navigate(active().chat)}>
									Stay on current branch
								</button>
							</div>
						)}
					</Show>
					<Show when={!switching() && conversation().connection() === "offline"}>
						<div class="banner" role="status">
							{conversation().issue() || "Connection interrupted. Nest may still be working."}
							<button type="button" class="text-button" onClick={() => conversation().reconnect()}>
								Retry now
							</button>
						</div>
					</Show>
					<section
						class="scroll"
						data-vim-transcript
						tabindex={-1}
						aria-label="Conversation"
						ref={scroll}
						onScroll={() => setFollowing(scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 56)}
					>
						<div class="stream" ref={stream} classList={{ empty: !hasContent() && !busy() }}>
							<Show when={conversation().before() !== null}>
								<div class="older">
									<button
										type="button"
										class="secondary"
										data-vim-hint="he"
										disabled={switching() || conversation().loadingHistory()}
										onClick={() => void older()}
									>
										Load earlier messages
									</button>
								</div>
							</Show>
							<Show when={!hasContent() && !busy()}>
								<div class="welcome">
									<div class="welcome-icon">
										<Waypoints size={32} strokeWidth={1.4} />
									</div>
									<div class="overline">YOUR LOCAL AGENT</div>
									<h1>What are we working on?</h1>
									<p>Ask a question, explore a codebase, or hand off a task.</p>
									<div class="suggestions">
										<button
											type="button"
											onClick={() => {
												changeText("Give me a quick tour of this codebase.");
												editor.focus();
											}}
										>
											Explore the codebase <ChevronRight size={14} />
										</button>
										<button
											type="button"
											onClick={() => {
												changeText("Help me make a plan for ");
												editor.focus();
											}}
										>
											Plan a change <ChevronRight size={14} />
										</button>
									</div>
								</div>
							</Show>
							<Timeline
								entries={conversation().entries()}
								completed={completed()}
								fork={fork}
								forkDisabled={forkDisabled()}
								open={navigate}
							/>
							<Show when={busy()}>
								<div class="live">
									<span class="working">
										<i />
										{conversation().progress()?.compacting
											? "Compacting context"
											: conversation().progress()?.tools.length
												? "Running tools"
												: "Working"}
									</span>
									<Show when={conversation().progress()?.generation?.text}>
										{(partial) => <div class="plain">{partial()}</div>}
									</Show>
								</div>
							</Show>
						</div>
					</section>
					<div class="composer-wrap">
						<Show when={!following() && hasContent()}>
							<button
								type="button"
								class="jump secondary"
								data-vim-hint="la"
								onClick={() => setFollowing(true)}
							>
								<ArrowDown size={14} /> Latest
							</button>
						</Show>
						<div class="sr-only" role="status" aria-atomic="true" aria-label="Composer status">
							{[receiptStatus().summary, receiptStatus().detail, forkMessage(), notice(), placementMessage()]
								.filter(Boolean)
								.join(". ")}
						</div>
						<Show when={hasNotices()}>
							<button
								type="button"
								class="notices-toggle text-button"
								aria-expanded={noticesExpanded()}
								aria-controls="composer-notices"
								data-vim-hint="re"
								onClick={() => setNoticesExpanded(!noticesExpanded())}
							>
								<span>{noticesExpanded() ? "Hide" : "Show"} receipts and status</span>
								<span class="notices-cues">
									<Show when={receiptStatus().summary}>
										<span class="notices-summary" classList={{ attention: receiptStatus().attention }}>
											{receiptStatus().summary}
										</span>
									</Show>
									<Show
										when={forks().error()}
										fallback={
											<Show when={!receiptStatus().summary && !notice()}>
												<span class="notices-summary">{forkMessage()}</span>
											</Show>
										}
									>
										<span class="notices-summary attention">Fork needs attention</span>
									</Show>
									<Show when={notice() || placementMessage()}>
										<span class="notices-summary attention">Needs attention</span>
									</Show>
								</span>
							</button>
						</Show>
						<div
							id="composer-notices"
							class="composer-notices"
							data-vim-scroll
							tabindex={-1}
							classList={{ expanded: noticesExpanded() }}
							inert={switching()}
						>
							<ForkStatus
								forks={forks()}
								connected={connected()}
								message={forkMessage()}
								focusEditor={() => editor.focus()}
								open={navigate}
							/>
							<Show when={placementMessage()}>
								<div class="notice">
									{placementMessage()}
									<Show when={admission().holder()?.operation !== "input"}>
										<button type="button" class="text-button" onClick={openBranchPanel}>
											Review saved action
										</button>
									</Show>
								</div>
							</Show>
							<Show when={notice()}>
								<div class="notice">
									{notice()}
									<button
										type="button"
										aria-label="Dismiss message"
										class="icon"
										onClick={() => setNotice("")}
									>
										<X size={15} />
									</button>
								</div>
							</Show>
							<PromptReceipts
								conversation={conversation()}
								receipts={receipts()}
								connected={connected()}
								canRetry={(draft) =>
									workspaceVerified() &&
									!conversation().sending() &&
									(draft.operation === "steer" ||
										!admission().holder() ||
										admission().holder()?.requestId === draft.id)
								}
								focusEditor={() => editor.focus()}
								action={action}
							/>
						</div>
						<form
							class="composer"
							onSubmit={(event) => {
								event.preventDefault();
								void send("input");
							}}
						>
							<textarea
								data-vim-composer
								data-vim-hint="wr"
								ref={editor}
								aria-label="Message"
								rows={2}
								value={text()}
								readOnly={switching()}
								placeholder={busy() ? "Queue a follow-up…" : "Message Nest…"}
								onInput={(event) => changeText(event.currentTarget.value)}
								onKeyDown={(event) => {
									// Some IMEs report the commit key as Enter with isComposing already false.
									if (
										event.key === "Enter" &&
										!event.shiftKey &&
										!event.isComposing &&
										event.keyCode !== 229
									) {
										event.preventDefault();
										void send("input");
									}
								}}
							/>
							<div class="composer-bar">
								<button
									type="button"
									class="model"
									aria-label="Change model"
									data-vim-hint="mo"
									aria-description={modelLabel()}
									aria-haspopup="dialog"
									title="Change model for this branch"
									disabled={!connected()}
									onClick={(event) => openPanel("model", event.currentTarget)}
								>
									<CircleDot size={14} aria-hidden="true" />
									<span>{modelLabel()}</span>
									<ChevronDown size={12} aria-hidden="true" />
								</button>
								<span class="composer-spacer" />
								<Show when={active()} keyed>
									{(branch) => (
										<ClaudeHandoff
											client={branch.client}
											chat={branch.chat}
											admission={branch.admission}
											available={() => canSend() && !busy() && !branch.conversation.sending()}
											connected={connected}
											text={branch.conversation.text}
											consume={(original) => {
												if (active() === branch && !switching() && branch.conversation.text() === original) {
													branch.conversation.changeText("");
												}
											}}
											busy={branch.setClaudeBusy}
										/>
									)}
								</Show>
								<Show when={busy()}>
									<button
										type="button"
										class="text-button"
										disabled={!text().trim() || !workspaceVerified() || conversation().sending()}
										onClick={() => void send("steer")}
									>
										Steer
									</button>
									<button
										type="button"
										class="stop icon"
										title="Stop current work and queue"
										aria-label="Stop current work and queue"
										data-vim-hint="st"
										data-vim-action={conversation().progress()?.turn ?? undefined}
										disabled={!connected()}
										onClick={() => void action(conversation().stop)}
									>
										<Square size={15} />
									</button>
								</Show>
								<button
									type="submit"
									class="send"
									title={busy() ? "Queue follow-up" : "Send message"}
									aria-label={busy() ? "Queue follow-up" : "Send message"}
									data-vim-hint="se"
									disabled={!text().trim() || !canSend() || conversation().sending()}
								>
									<ArrowUp size={19} />
								</button>
							</div>
						</form>
						<div class="composer-foot">
							<span>
								<kbd>Enter</kbd> send <b>·</b> <kbd>Shift Enter</kbd> newline
							</span>
							<span>
								<i /> Runs locally
							</span>
						</div>
					</div>
				</Show>
			</main>
		</div>
	);
}

const root = document.getElementById("app");
if (!root) {
	throw new Error("Missing application root");
}
render(() => {
	const index = sessionSidebar();
	const layout = layoutState();
	const [selectedMachine, setSelectedMachine] = createSignal(machineFromUrl());
	const machine = () => index.machines().find(({ machine }) => machine.id === selectedMachine());
	const syncLocation = () => setSelectedMachine(machineFromUrl());
	window.addEventListener("popstate", syncLocation);
	onCleanup(() => window.removeEventListener("popstate", syncLocation));
	function switchMachine(row: SessionRow) {
		const { client, checkout, id } = row;
		index.seen(row);
		pushDestination(client.id, client.scope, index.draft(row) ?? id, client.root, checkout ?? "");
		if (layout.mobile()) {
			layout.setRail(false);
		}
		setSelectedMachine(client.id);
		layout.requestFocus();
	}
	const issue = () =>
		index.loadError() ||
		machine()?.issue ||
		(index.machines().length && !machine() ? "This machine is not configured." : "");
	return (
		<VimNavigation>
			<ContextMenus>
				<Show
					when={machine()?.client}
					keyed
					fallback={
						<div class="shell rail-open attach-fallback">
							<main class="project-landing attach-status">
								<h1>{issue() || "Connecting to Nest…"}</h1>
								<VimHelpButton />
								<Show when={index.loadError() || machine()?.issue}>
									<button
										type="button"
										class="secondary"
										onClick={() =>
											index.loadError() ? void index.discover() : index.refresh(selectedMachine())
										}
									>
										Retry connection
									</button>
								</Show>
							</main>
							<aside class="rail" aria-label="Workspace navigation">
								<div class="brand">Nest</div>
								<div class="nav-scroll">
									<SessionSidebarView index={index} open={switchMachine} />
								</div>
							</aside>
						</div>
					}
				>
					{(client) => <App client={client} index={index} switchMachine={switchMachine} layout={layout} />}
				</Show>
			</ContextMenus>
		</VimNavigation>
	);
}, root);
