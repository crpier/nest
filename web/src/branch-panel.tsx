import X from "lucide-solid/icons/x";
import { createEffect, createSignal, For, onCleanup, onMount, Show } from "solid-js";
import { endpoint } from "./api.ts";
import type { MachineClient, Model } from "./api.ts";
import type { branchActions } from "./branch-actions.ts";

function BranchName(props: {
	api: MachineClient["api"];
	chat: number;
	title?: string;
	canManage: boolean;
	refresh: () => Promise<void>;
}) {
	const owner = new AbortController();
	onCleanup(() => owner.abort());
	const [draft, setDraft] = createSignal<string>();
	const [busy, setBusy] = createSignal(false);
	const [message, setMessage] = createSignal("");
	const value = () => draft() ?? props.title ?? "";
	const disabled = () => !props.canManage || busy();

	async function save(title: string | null) {
		if (disabled()) {
			return;
		}
		setBusy(true);
		setMessage("");
		try {
			await props.api(endpoint(props.chat, "/branch-title"), {
				post: true,
				body: { title },
				signal: AbortSignal.any([owner.signal, AbortSignal.timeout(8000)]),
			});
			if (!owner.signal.aborted) {
				await props.refresh();
				setDraft(undefined);
				setMessage(title === null ? "Branch name cleared." : "Branch renamed.");
			}
		} catch (error) {
			if (!owner.signal.aborted) {
				setMessage(
					error instanceof Error && error.name !== "TimeoutError"
						? error.message
						: "Rename not confirmed. Check the branch name before retrying.",
				);
				await props.refresh();
			}
		} finally {
			if (!owner.signal.aborted) {
				setBusy(false);
			}
		}
	}

	return (
		<section class="branch-section" aria-labelledby="rename-branch-heading">
			<h3 id="rename-branch-heading">Rename branch</h3>
			<form
				onSubmit={(event) => {
					event.preventDefault();
					if (value().trim()) {
						void save(value().trim());
					}
				}}
			>
				<label for="branch-display-name">Branch name</label>
				<input
					id="branch-display-name"
					type="text"
					maxLength={160}
					value={value()}
					placeholder={`Branch ${props.chat}`}
					disabled={disabled()}
					onInput={(event) => setDraft(event.currentTarget.value)}
				/>
				<div class="branch-buttons">
					<button type="submit" class="text-button" disabled={disabled() || !value().trim()}>
						Save branch name
					</button>
					<button
						type="button"
						class="text-button"
						disabled={disabled() || !props.title}
						onClick={() => void save(null)}
					>
						Clear branch name
					</button>
				</div>
			</form>
			<p role="status">{message()}</p>
		</section>
	);
}

type CatalogModel = Model & { name: string; contextWindow: number };
const labels = {
	"switch-model": "Model switch",
	"compact-here": "Compact here",
	compaction: "Compact after queue",
	"auto-name": "Auto-name",
	"merge-back": "Merge back",
};

export function BranchPanel(props: {
	api: MachineClient["api"];
	chat: number;
	activeModel?: Model | null;
	modelOnly: boolean;
	title?: string;
	branchTitle?: string;
	refreshBranchTitle: () => Promise<void>;
	canManage: boolean;
	orderedBlocked: boolean;
	canFork: boolean;
	hasForkParent: boolean;
	commands: ReturnType<typeof branchActions>;
	fork: (model?: Model) => void;
	refreshTitle: () => void;
	refreshModel: () => void;
	close: () => void;
}) {
	let dialog!: HTMLDialogElement;
	let modelPicker!: HTMLSelectElement;
	let activeModelStatus!: HTMLParagraphElement;
	let receiptsHeading!: HTMLHeadingElement;
	let titleEdits = 0;
	let titleDirty = false;
	const owner = new AbortController();
	const [catalog, setCatalog] = createSignal<Array<CatalogModel>>();
	const [catalogError, setCatalogError] = createSignal("");
	const [selected, select] = createSignal<CatalogModel>();
	const [title, setTitle] = createSignal(props.title ?? "");
	const [titleBusy, setTitleBusy] = createSignal(false);
	const [titleMessage, setTitleMessage] = createSignal("");
	createEffect(() => {
		const current = props.title ?? "";
		if (!titleDirty) {
			setTitle(current);
		}
	});
	const canStart = (kind: (typeof props.commands.kinds)[number]) =>
		props.canManage &&
		props.commands.canStart(kind) &&
		((kind !== "switch-model" && kind !== "compact-here") || !props.orderedBlocked);
	const canSwitch = () => {
		const model = selected();
		return (
			model !== undefined &&
			canStart("switch-model") &&
			(model.provider !== props.activeModel?.provider || model.modelId !== props.activeModel.modelId)
		);
	};
	const visibleKinds = () => (props.modelOnly ? (["switch-model"] as const) : props.commands.kinds);
	const receiptCount = () => visibleKinds().filter((kind) => props.commands.records()[kind]).length;
	const announcement = () =>
		visibleKinds()
			.flatMap((kind) => {
				const item = props.commands.records()[kind];
				return item
					? [
							`${labels[kind]}: ${item.phase !== "ready" ? item.phase : (item.receipt?.status ?? (item.intent.confirmed ? "Accepted" : "Unconfirmed"))}${item.issue ? `. ${item.issue}` : ""}`,
						]
					: [];
			})
			.join(". ");
	onMount(() => {
		dialog.showModal();
		if (props.modelOnly) {
			activeModelStatus.focus();
		}
		void loadCatalog();
	});
	onCleanup(() => owner.abort());

	async function loadCatalog() {
		setCatalogError("");
		try {
			const { models } = await props.api<{ models: Array<CatalogModel> }>("/models", {
				signal: AbortSignal.any([owner.signal, AbortSignal.timeout(5000)]),
			});
			if (!owner.signal.aborted) {
				setCatalog(models);
				if (props.modelOnly && models.length && document.activeElement === activeModelStatus) {
					modelPicker.focus();
				}
			}
		} catch {
			if (!owner.signal.aborted) {
				setCatalogError("Could not load the daemon’s model catalog.");
			}
		}
	}

	async function saveTitle(value: string | null) {
		if (!props.canManage || titleBusy()) {
			return;
		}
		const revision = titleEdits;
		setTitleBusy(true);
		setTitleMessage("");
		try {
			const result = await props.api<{ root: number; title: string } | null>(endpoint(props.chat, "/title"), {
				post: true,
				body: { title: value },
				signal: AbortSignal.any([owner.signal, AbortSignal.timeout(8000)]),
			});
			if (!owner.signal.aborted) {
				if (titleEdits === revision) {
					titleDirty = false;
					setTitle(result?.title ?? "");
				}
				setTitleMessage(result ? "Session title saved." : "Session title cleared.");
			}
		} catch (error) {
			if (!owner.signal.aborted) {
				setTitleMessage(
					error instanceof Error && error.name !== "TimeoutError"
						? error.message
						: "Title update not confirmed. Check the session title before retrying.",
				);
			}
		} finally {
			if (!owner.signal.aborted) {
				props.refreshTitle();
				setTitleBusy(false);
			}
		}
	}

	function fork(model?: Model) {
		if (!props.canFork) {
			return;
		}
		dialog.close();
		props.fork(model);
	}

	return (
		<dialog
			ref={dialog}
			class="project-dialog branch-panel"
			aria-labelledby="branch-panel-title"
			onClose={props.close}
		>
			<div class="dialog-title">
				<h2 id="branch-panel-title">{props.modelOnly ? "Change model" : "Branch actions"}</h2>
				<button type="button" class="text-button" onClick={() => receiptsHeading.focus()}>
					Receipts{receiptCount() ? ` (${receiptCount()})` : ""}
				</button>
				<button
					type="button"
					class="icon"
					aria-label={props.modelOnly ? "Close model picker" : "Close branch actions"}
					onClick={() => dialog.close()}
				>
					<X size={18} />
				</button>
			</div>
			<div class="branch-panel-body" data-vim-scroll tabindex={-1} role="group" aria-label="Branch controls">
				<div class="sr-only" role="status" aria-label="Branch action status" aria-atomic="true">
					{announcement()}
				</div>
				<Show when={props.orderedBlocked || props.commands.unplaced()}>
					<p>Resolve the earlier prompt or ordered action before adding another ordered action.</p>
				</Show>
				<section class="branch-section" aria-labelledby="branch-model-title">
					<h3 id="branch-model-title">{props.modelOnly ? "Branch model" : "Model and fork"}</h3>
					<p ref={activeModelStatus} tabindex={-1} role="status" aria-atomic="true">
						Active model:{" "}
						<strong>
							{props.activeModel
								? `${props.activeModel.provider} / ${props.activeModel.modelId}`
								: props.activeModel === null
									? "No active model"
									: "Model not verified"}
						</strong>
					</p>
					<Show when={props.activeModel === undefined}>
						<button
							type="button"
							class="text-button"
							disabled={!props.canManage}
							onClick={() => {
								activeModelStatus.focus();
								props.refreshModel();
							}}
						>
							Check active model
						</button>
					</Show>
					<label for="branch-model">Exact model</label>
					<select
						id="branch-model"
						data-vim-hint="mo"
						ref={modelPicker}
						disabled={!catalog()?.length}
						onChange={() => select(catalog()?.[modelPicker.selectedIndex - 1])}
					>
						<option value="">
							{catalog()
								? "Select a provider and model"
								: catalogError()
									? "Model catalog unavailable"
									: "Loading model catalog…"}
						</option>
						<For each={catalog()}>
							{(item, index) => (
								<option value={index()}>
									{item.provider} / {item.modelId} — {item.name}
								</option>
							)}
						</For>
					</select>
					<Show when={catalogError()}>
						<p class="danger" role="status">
							{catalogError()}
						</p>
						<button type="button" class="text-button" onClick={() => void loadCatalog()}>
							Reload models
						</button>
					</Show>
					<p>
						Switching applies only to this branch, after work already queued ahead of it. Later messages use
						the new model once the switch succeeds.
					</p>
					<div class="branch-buttons">
						<button
							type="button"
							class="secondary"
							data-vim-hint="sw"
							aria-disabled={!canSwitch()}
							onClick={() => {
								const model = selected();
								if (model && canSwitch()) {
									void props.commands.start({
										kind: "switch-model",
										model: { provider: model.provider, modelId: model.modelId },
									});
								}
							}}
						>
							Queue model switch
						</button>
						<Show when={!props.modelOnly}>
							<button
								type="button"
								class="secondary"
								data-vim-hint="fo"
								disabled={!props.canFork || !props.activeModel}
								onClick={() => {
									if (props.activeModel) {
										fork();
									}
								}}
							>
								Fork tip with current model
							</button>
							<button
								type="button"
								class="secondary"
								data-vim-hint="fm"
								disabled={!props.canFork || !selected()}
								onClick={() => {
									const model = selected();
									if (model) {
										fork({ provider: model.provider, modelId: model.modelId });
									}
								}}
							>
								Fork tip with selected model
							</button>
						</Show>
					</div>
				</section>
				<Show when={!props.modelOnly}>
					<section class="branch-section" aria-labelledby="branch-context-title">
						<h3 id="branch-context-title">Context</h3>
						<p>
							Compact here goes before later follow-ups. Compact after queue waits until ordinary work drains.
							To repeat an action, dismiss its completed receipt first.
						</p>
						<div class="branch-buttons">
							<button
								type="button"
								class="secondary"
								aria-disabled={!canStart("compact-here")}
								onClick={() => {
									if (canStart("compact-here")) {
										void props.commands.start({ kind: "compact-here" });
									}
								}}
							>
								Compact here
							</button>
							<button
								type="button"
								class="secondary"
								aria-disabled={!canStart("compaction")}
								onClick={() => {
									if (canStart("compaction")) {
										void props.commands.start({ kind: "compaction" });
									}
								}}
							>
								Compact after queue
							</button>
							<Show when={props.hasForkParent}>
								<button
									type="button"
									class="secondary"
									disabled={!canStart("merge-back")}
									onClick={() => void props.commands.start({ kind: "merge-back" })}
								>
									Merge back as summary
								</button>
							</Show>
						</div>
						<Show when={props.hasForkParent}>
							<p>
								Merge-back appends a summary to the parent. It does not merge Git changes or start a parent
								turn.
							</p>
						</Show>
					</section>
					<Show when={props.hasForkParent && props.chat} keyed>
						{(chat) => (
							<BranchName
								api={props.api}
								chat={chat}
								title={props.branchTitle}
								canManage={props.canManage}
								refresh={props.refreshBranchTitle}
							/>
						)}
					</Show>
					<section class="branch-section" aria-labelledby="branch-name-title">
						<h3 id="branch-name-title">Session name</h3>
						<p>To generate over a manual title, clear it first.</p>
						<form
							onSubmit={(event) => {
								event.preventDefault();
								if (title().trim()) {
									void saveTitle(title().trim());
								}
							}}
						>
							<label for="branch-title">Session title</label>
							<input
								id="branch-title"
								maxlength={160}
								value={title()}
								onInput={(event) => {
									titleEdits += 1;
									titleDirty = true;
									setTitle(event.currentTarget.value);
								}}
							/>
							<div class="branch-buttons">
								<button
									type="submit"
									class="secondary"
									aria-disabled={!props.canManage || titleBusy() || !title().trim()}
								>
									Save title
								</button>
								<button
									type="button"
									class="secondary"
									aria-disabled={!props.canManage || titleBusy() || !props.title}
									onClick={() => {
										if (props.title) {
											void saveTitle(null);
										}
									}}
								>
									Clear title
								</button>
								<button
									type="button"
									class="secondary"
									aria-disabled={!canStart("auto-name")}
									onClick={() => {
										if (canStart("auto-name")) {
											void props.commands.start({ kind: "auto-name" });
										}
									}}
								>
									Generate title
								</button>
							</div>
						</form>
						<Show when={titleMessage()}>
							<p role="status">{titleMessage()}</p>
						</Show>
					</section>
				</Show>
				<section class="branch-section branch-receipts" aria-labelledby="branch-receipts-title">
					<h3 id="branch-receipts-title" ref={receiptsHeading} tabindex={-1}>
						Action receipts
					</h3>
					<Show when={props.commands.issue()}>
						<p class="danger" role="status">
							{props.commands.issue()}
						</p>
					</Show>
					<Show when={!props.modelOnly && props.commands.conflict()}>
						<button
							type="button"
							class="secondary"
							disabled={!props.canManage}
							onClick={() => {
								receiptsHeading.focus();
								props.commands.inspectConflict();
							}}
						>
							Check existing request
						</button>
					</Show>
					<Show when={!receiptCount()}>
						<p>
							{props.modelOnly ? "No saved model switch on this branch." : "No saved actions on this branch."}
						</p>
					</Show>
					<For each={visibleKinds()}>
						{(kind) => (
							<Show when={props.commands.records()[kind]}>
								{(item) => {
									const busy = () => item().phase !== "ready";
									const receiptStatus = () => item().receipt?.status;
									const exact = () => {
										const { intent } = item();
										return intent.kind === "switch-model" ? intent.model : undefined;
									};
									return (
										<article
											class="action-card"
											data-vim-action={item().intent.requestId}
											aria-label={`${labels[kind]} receipt`}
										>
											<strong>
												{labels[kind]} ·{" "}
												{receiptStatus() ??
													(busy() ? item().phase : item().intent.confirmed ? "Accepted" : "Unconfirmed")}
											</strong>
											<Show when={item().external}>
												<span>Existing request · {item().intent.requestId}</span>
											</Show>
											<Show when={exact()}>
												{(model) => (
													<span>
														{model().provider} / {model().modelId}
													</span>
												)}
											</Show>
											<Show when={item().receipt?.warning}>
												<p>This branch still has uncompacted context.</p>
											</Show>
											<Show when={item().receipt?.title || item().receipt?.reason}>
												<p>{item().receipt?.title ?? item().receipt?.reason}</p>
											</Show>
											<Show when={item().issue}>
												<p class="danger">{item().issue}</p>
											</Show>
											<div class="branch-buttons">
												<button
													type="button"
													class="text-button"
													aria-disabled={!props.canManage || busy()}
													onClick={() => props.commands.act(item(), "status")}
												>
													Check status
												</button>
												<Show when={item().retry}>
													<button
														type="button"
														class="text-button"
														disabled={!props.canManage || busy()}
														onClick={() => props.commands.act(item(), "submit")}
													>
														Retry same action
													</button>
												</Show>
												<Show
													when={
														receiptStatus() === "queued" && (kind === "compaction" || kind === "merge-back")
													}
												>
													<button
														type="button"
														class="text-button"
														disabled={!props.canManage || busy()}
														onClick={() => props.commands.act(item(), "cancel")}
													>
														Cancel action
													</button>
												</Show>
												<Show
													when={
														(receiptStatus() || item().external) &&
														receiptStatus() !== "queued" &&
														receiptStatus() !== "running"
													}
												>
													<button
														type="button"
														class="text-button"
														disabled={busy()}
														onClick={() => {
															receiptsHeading.focus();
															props.commands.forget(item());
														}}
													>
														Dismiss receipt
													</button>
												</Show>
											</div>
										</article>
									);
								}}
							</Show>
						)}
					</For>
				</section>
			</div>
		</dialog>
	);
}
