import FolderGit2 from "lucide-solid/icons/folder-git-2";
import X from "lucide-solid/icons/x";
import { createEffect, createSignal, onCleanup, onMount, Show } from "solid-js";
import type { BashJobRuntime } from "../../src/bash-jobs.ts";
import type { SessionSettlement } from "../../src/session-settlement.ts";
import type { SettlementStatus } from "../../src/settlement-state.ts";
import { ApiError, endpoint } from "./api.ts";
import type { MachineClient } from "./api.ts";

type Checkout = Awaited<ReturnType<SessionSettlement["inspect"]>>;
type Jobs = Awaited<ReturnType<BashJobRuntime["list"]>>;
export type SettlementBlocker = { branch: number; job: string };

type Receipt = { requestId: string; outcome: SettlementStatus | undefined };

export function CheckoutPanel(props: {
	client: MachineClient;
	session: number;
	connected: boolean;
	settled: boolean;
	close: () => void;
	openHolder: (holder: number, checkout: string) => void;
	openJob: (job: SettlementBlocker) => void;
	refreshSessions: () => void;
}) {
	let dialog!: HTMLDialogElement;
	let closeButton!: HTMLButtonElement;
	let settleButton: HTMLButtonElement | undefined;
	const owner = new AbortController();
	const key = `${props.client.scope}:settlement:${props.session}`;
	const [checkout, setCheckout] = createSignal<Checkout>();
	const [receipt, setReceipt] = createSignal<Receipt>();
	const [acknowledged, setAcknowledged] = createSignal(false);
	const [verified, setVerified] = createSignal(false);
	const [busy, setBusy] = createSignal(false);
	const [confirming, setConfirming] = createSignal(false);
	const [readIssue, setReadIssue] = createSignal("");
	const [writeIssue, setWriteIssue] = createSignal("");
	const [version, refresh] = createSignal(0);
	let refreshed: string | undefined;
	const activeCutoff = () => checkout()?.settlement;
	const currentReceipt = (): Receipt | undefined => {
		const cutoff = activeCutoff();
		return cutoff ? { requestId: cutoff.requestId, outcome: cutoff } : receipt();
	};
	const previousReceipt = () => {
		const saved = receipt();
		const cutoff = activeCutoff();
		return cutoff && saved && cutoff.requestId !== saved.requestId ? saved : undefined;
	};

	onMount(() => {
		dialog.showModal();
		closeButton.focus();
	});
	onCleanup(() => owner.abort());

	createEffect(() => {
		version();
		setVerified(false);
		if (!props.connected || busy()) {
			return;
		}
		const read = new AbortController();
		let timer: ReturnType<typeof setTimeout> | undefined;
		async function inspect() {
			const signal = AbortSignal.any([read.signal, AbortSignal.timeout(4000)]);
			try {
				const snapshot = await props.client.api<Checkout>(endpoint(props.session, "/checkout"), { signal });
				if (snapshot.session !== props.session) {
					throw new Error("Session no longer matches");
				}
				const saved = sessionStorage.getItem(key);
				const cutoff = snapshot.settlement;
				let outcome: SettlementStatus | undefined;
				if (saved && cutoff?.requestId === saved) {
					outcome = cutoff;
				} else if (saved) {
					outcome = await props.client
						.api<SettlementStatus>(route(props.session, saved), { signal })
						.catch((error: unknown) => {
							if (error instanceof ApiError && error.status === 404) {
								return undefined;
							}
							throw error;
						});
				}
				const blocker = interruption(cutoff ?? outcome);
				const lost = claudeInterruption(cutoff ?? outcome);
				const job = blocker
					? await props.client.api<{ jobs: Jobs }>(endpoint(blocker.branch, "/jobs"), { signal }).then(
							({ jobs }) => jobs[blocker.job],
							() => undefined,
						)
					: undefined;
				const claude = lost
					? await props.client.api<{ acknowledged?: true }>(claudeReceiptRoute(lost), { signal })
					: undefined;
				if (read.signal.aborted) {
					return;
				}
				setCheckout(snapshot);
				setAcknowledged(
					claude?.acknowledged === true || (job?.state === "interrupted" && job.acknowledged === true),
				);
				setReceipt(saved ? { requestId: saved, outcome } : undefined);
				setVerified(true);
				setReadIssue("");
				if (outcome) {
					setWriteIssue("");
				}
				if (outcome?.status === "settled" && saved && refreshed !== saved) {
					refreshed = saved;
					props.refreshSessions();
				}
			} catch {
				if (!read.signal.aborted) {
					setVerified(false);
					setReadIssue("Could not verify current checkout or settlement status.");
				}
			} finally {
				if (!read.signal.aborted) {
					timer = setTimeout(() => void inspect(), 1700);
				}
			}
		}
		void inspect();
		onCleanup(() => {
			read.abort();
			clearTimeout(timer);
		});
	});

	const canWrite = () => props.connected && verified() && !busy() && checkout()?.removal === null;
	const thisOrNoHolder = () => checkout()?.holder === null || checkout()?.holder === props.session;
	const canStart = () => {
		const current = currentReceipt();
		return (
			canWrite() &&
			thisOrNoHolder() &&
			(!current ||
				current.outcome?.status === "cancelled" ||
				(current.outcome?.status === "settled" && (!props.settled || checkout()?.holder === props.session)))
		);
	};
	const canRetry = () => {
		const current = currentReceipt();
		return (
			canWrite() &&
			current &&
			(current.outcome
				? (current.outcome.status === "interrupted" || current.outcome.status === "claude-interrupted") &&
					acknowledged()
				: thisOrNoHolder())
		);
	};

	async function acknowledgeClaude(lost: NonNullable<ReturnType<typeof claudeInterruption>>) {
		if (!canWrite() || acknowledged()) {
			return;
		}
		setBusy(true);
		setWriteIssue("");
		try {
			await props.client.api(`${claudeReceiptRoute(lost)}&acknowledge=1`, {
				post: true,
				signal: AbortSignal.any([owner.signal, AbortSignal.timeout(5000)]),
			});
		} catch {
			if (!owner.signal.aborted) {
				setWriteIssue("Acknowledgment not confirmed. Checking the handoff receipt.");
			}
		} finally {
			if (!owner.signal.aborted) {
				setBusy(false);
			}
		}
	}

	async function submit(intent: "start" | "retry") {
		if (intent === "start" ? !canStart() || !confirming() : !canRetry()) {
			return;
		}
		const requestId = intent === "start" ? crypto.randomUUID() : currentReceipt()?.requestId;
		if (!requestId) {
			return;
		}
		setBusy(true);
		setVerified(false);
		setConfirming(false);
		setWriteIssue("");
		try {
			sessionStorage.setItem(key, requestId);
		} catch {
			setWriteIssue("Could not save the request ID. Settlement was not sent.");
			setBusy(false);
			return;
		}
		try {
			const outcome = await props.client.api<SettlementStatus>(route(props.session, requestId), {
				post: true,
				signal: AbortSignal.any([owner.signal, AbortSignal.timeout(5000)]),
			});
			if (!owner.signal.aborted) {
				setReceipt({ requestId, outcome });
			}
		} catch (error) {
			if (!owner.signal.aborted) {
				if (error instanceof ApiError && error.code === "settlement_pending") {
					setWriteIssue("Another settlement is already active. This request did not start a cutoff.");
				} else {
					setWriteIssue("Settlement not confirmed. Checking status without sending it again.");
				}
			}
		} finally {
			if (!owner.signal.aborted) {
				setBusy(false);
				closeButton.focus();
			}
		}
	}

	return (
		<dialog
			ref={dialog}
			class="project-dialog checkout-dialog"
			aria-labelledby="checkout-title"
			onClose={props.close}
		>
			<div class="dialog-title">
				<FolderGit2 size={18} aria-hidden="true" />
				<h2 id="checkout-title">Checkout</h2>
				<button
					ref={closeButton}
					type="button"
					class="icon"
					aria-label="Close checkout"
					onClick={() => dialog.close()}
				>
					<X size={18} />
				</button>
			</div>
			<Show when={checkout()}>
				{(current) => (
					<>
						<p class="checkout-path">{current().checkout}</p>
						<div class="checkout-holder">
							<strong>
								{current().removal === "removed"
									? "Worktree removed"
									: current().removal === "removing"
										? "Worktree removal in progress"
										: current().holder === props.session
											? "Held by this session"
											: current().holder
												? `Held by session ${current().holder}`
												: "No session holds this checkout"}
							</strong>
							<Show
								when={current().holder && current().holder !== props.session ? current().holder : undefined}
							>
								{(holder) => (
									<button
										type="button"
										class="secondary"
										disabled={!props.connected || !verified()}
										data-vim-hint="op"
										data-vim-action={holder()}
										onClick={() => props.openHolder(holder(), current().checkout)}
									>
										Open holding session
									</button>
								)}
							</Show>
						</div>
					</>
				)}
			</Show>
			<Show when={!verified() && props.connected && !busy() && !readIssue()}>
				<p role="status">Checking checkout…</p>
			</Show>
			<Show when={!props.connected || readIssue()}>
				<p role="status">
					{!props.connected ? "Disconnected. Checkout controls are unavailable." : readIssue()}
				</p>
				<Show when={props.connected}>
					<button type="button" class="text-button" onClick={() => refresh((value) => value + 1)}>
						Check status
					</button>
				</Show>
			</Show>
			<Show when={writeIssue()}>
				<p role="alert">{writeIssue()}</p>
			</Show>
			<Show when={busy()}>
				<p role="status">Requesting settlement…</p>
			</Show>
			<Show when={previousReceipt()}>
				{(saved) => (
					<div class="checkout-settlement">
						<p>Saved settlement request</p>
						<strong role="status">{settlementLabel(saved().outcome)}</strong>
					</div>
				)}
			</Show>
			<Show when={currentReceipt()}>
				{(current) => (
					<div class="checkout-settlement" data-vim-action={current().requestId}>
						<Show when={previousReceipt()}>
							<p>Active settlement</p>
						</Show>
						<strong role="status">{settlementLabel(current().outcome)}</strong>
						<Show when={interruption(current().outcome)}>
							{(interrupted) => (
								<>
									<p>
										{acknowledged()
											? "The interruption was acknowledged. Retry this settlement to continue."
											: `Bash job #${interrupted().job} may still be running. Check the workspace and acknowledge the interruption before retrying.`}
									</p>
									<button
										type="button"
										class="secondary"
										disabled={!props.connected || !verified()}
										data-vim-hint="jo"
										data-vim-action={`${interrupted().branch}:${interrupted().job}`}
										onClick={() => props.openJob(interrupted())}
									>
										Open Bash job #{interrupted().job}
									</button>
								</>
							)}
						</Show>
						<Show when={claudeInterruption(current().outcome)}>
							{(lost) => (
								<>
									<p>
										{acknowledged()
											? "The interruption was acknowledged. Retry this settlement to continue."
											: "The Claude Code launcher was lost. Check that the process is no longer using the checkout before acknowledging. Acknowledgment does not stop it or release the claim."}
									</p>
									<Show when={!acknowledged()}>
										<button
											type="button"
											class="secondary"
											disabled={!canWrite()}
											data-vim-hint="ac"
											data-vim-action={`${lost().branch}:${lost().handoff}`}
											onClick={() => void acknowledgeClaude(lost())}
										>
											I checked the checkout
										</button>
									</Show>
								</>
							)}
						</Show>
						<Show when={canRetry()}>
							<button type="button" class="secondary" data-vim-hint="rt" onClick={() => void submit("retry")}>
								Retry settlement
							</button>
						</Show>
					</div>
				)}
			</Show>
			<Show when={!currentReceipt() && props.settled}>
				<p>This session is settled.</p>
			</Show>
			<Show when={canStart() && (!props.settled || checkout()?.holder === props.session)}>
				<Show
					when={confirming()}
					fallback={
						<div class="dialog-buttons">
							<button
								type="button"
								class="secondary"
								ref={(button) => {
									settleButton = button;
								}}
								data-vim-hint="ss"
								onClick={() => setConfirming(true)}
							>
								Settle session
							</button>
						</div>
					}
				>
					<div class="work-confirm">
						<p id="settlement-warning">
							Wait for work already accepted across this session, including background results, then release
							its checkout claim. This pauses loops and goals. It does not stop current work or remove files.
						</p>
						<div class="dialog-buttons">
							<button
								type="button"
								class="secondary"
								aria-describedby="settlement-warning"
								ref={(button) => queueMicrotask(() => button.focus())}
								onClick={() => {
									setConfirming(false);
									queueMicrotask(() => settleButton?.focus());
								}}
							>
								Go back
							</button>
							<button
								type="button"
								class="primary"
								aria-describedby="settlement-warning"
								data-vim-hint="cf"
								onClick={() => void submit("start")}
							>
								Confirm settlement
							</button>
						</div>
					</div>
				</Show>
			</Show>
		</dialog>
	);
}

function interruption(outcome: SettlementStatus | undefined) {
	return outcome?.status === "interrupted" ? outcome : undefined;
}

function claudeInterruption(outcome: SettlementStatus | undefined) {
	return outcome?.status === "claude-interrupted" ? outcome : undefined;
}

function claudeReceiptRoute(lost: NonNullable<ReturnType<typeof claudeInterruption>>) {
	return `${endpoint(lost.branch, "/claude-code")}?requestId=${encodeURIComponent(lost.handoff)}`;
}

function route(session: number, requestId: string) {
	return endpoint(session, `/settlement?${new URLSearchParams({ requestId })}`);
}

function settlementLabel(outcome: SettlementStatus | undefined) {
	switch (outcome?.status) {
		case "waiting":
			return "Waiting for accepted work to finish";
		case "settled":
			return "Settlement completed";
		case "interrupted":
			return "Settlement blocked by an interrupted Bash job";
		case "claude-interrupted":
			return "Settlement blocked by an interrupted Claude Code handoff";
		case "cancelled":
			return outcome.reason === "stopped"
				? "Settlement cancelled because work was stopped"
				: "Settlement cancelled because work failed";
		default:
			return "Settlement request not found yet";
	}
}
