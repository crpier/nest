import Activity from "lucide-solid/icons/activity";
import X from "lucide-solid/icons/x";
import { createEffect, createSignal, For, onCleanup, onMount, Show } from "solid-js";
import type { BashJobRuntime } from "../../src/bash-jobs.ts";
import type { DelegateCancellationStatus } from "../../src/delegation.ts";
import { definitelyRejected, endpoint } from "./api.ts";
import type { MachineClient } from "./api.ts";

type Jobs = Awaited<ReturnType<BashJobRuntime["list"]>>;
type Job = Jobs[string];
type JobAction = { kind: "cancel-job" | "acknowledge"; id: string };
type Action = JobAction | { kind: "cancel-delegate" };

/** Keep writes bound to their original chat while the user navigates this installation. */
export function backgroundRecovery() {
	const [records, setRecords] = createSignal<ReadonlyArray<{ chat: number; action: Action }>>([]);
	return {
		forChat: (chat: number) =>
			records()
				.filter((record) => record.chat === chat)
				.map(({ action }) => action),
		start: (chat: number, action: Action) => setRecords((current) => [...current, { chat, action }]),
		resolve(chat: number, observed: (action: Action) => boolean) {
			setRecords((current) => {
				const next = current.filter((record) => record.chat !== chat || !observed(record.action));
				return next.length === current.length ? current : next;
			});
		},
	};
}

export function BackgroundWork(props: {
	chat: number;
	api: MachineClient["api"];
	connected: boolean;
	delegate: boolean;
	revealJob: () => string | undefined;
	clearReveal: () => void;
	returnToSettlement: () => void;
	recovery: ReturnType<typeof backgroundRecovery>;
}) {
	const [jobs, setJobs] = createSignal<Jobs>();
	const [delegate, setDelegate] = createSignal<DelegateCancellationStatus["status"]>();
	const [opened, setOpened] = createSignal(false);
	const [consent, setConsent] = createSignal<Action>();
	const [pending, setPending] = createSignal<Action>();
	const [jobIssue, setJobIssue] = createSignal(false);
	const [delegateIssue, setDelegateIssue] = createSignal(false);
	const [rejected, setRejected] = createSignal("");
	const unconfirmed = () => props.recovery.forChat(props.chat);
	const [revision, refresh] = createSignal(0);
	let trigger!: HTMLButtonElement;
	let dialog!: HTMLDialogElement;
	let mounted = true;
	let focusedJob: string | undefined;
	let returning = false;
	let actionTrigger: HTMLButtonElement | undefined;
	function confirm(action: Action, trigger: HTMLButtonElement) {
		actionTrigger = trigger;
		setConsent(action);
	}
	function dismissConfirmation() {
		setConsent(undefined);
		actionTrigger?.focus();
	}
	const [tabVisible, setTabVisible] = createSignal(!document.hidden);
	const visibilityChanged = () => setTabVisible(!document.hidden);
	onMount(() => document.addEventListener("visibilitychange", visibilityChanged));
	onCleanup(() => {
		mounted = false;
		document.removeEventListener("visibilitychange", visibilityChanged);
	});

	createEffect(() => {
		revision();
		const readDelegate = opened() && props.delegate;
		if (!props.connected || !tabVisible() || pending()) {
			return;
		}
		const controller = new AbortController();
		let timer: ReturnType<typeof setTimeout> | undefined;
		const read = async () => {
			const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(3500)]);
			await Promise.all([
				props.api<{ jobs: Jobs }>(endpoint(props.chat, "/jobs"), { signal }).then(
					({ jobs }) => {
						if (controller.signal.aborted) {
							return;
						}
						setJobs(jobs);
						setJobIssue(false);
						props.recovery.resolve(
							props.chat,
							(action) => action.kind !== "cancel-delegate" && jobActionObserved(action, jobs[action.id]),
						);
					},
					() => {
						if (!controller.signal.aborted) {
							setJobIssue(true);
						}
					},
				),
				readDelegate &&
					props
						.api<DelegateCancellationStatus>(endpoint(props.chat, "/delegate-cancellation"), { signal })
						.then(
							({ status }) => {
								if (controller.signal.aborted) {
									return;
								}
								setDelegate(status);
								setDelegateIssue(false);
								if (status !== "not-requested") {
									props.recovery.resolve(props.chat, (action) => action.kind === "cancel-delegate");
								}
							},
							() => {
								if (!controller.signal.aborted) {
									setDelegateIssue(true);
								}
							},
						),
			]);
			if (!controller.signal.aborted) {
				timer = setTimeout(() => void read(), 2000);
			}
		};
		void read();
		onCleanup(() => {
			controller.abort();
			clearTimeout(timer);
		});
	});

	createEffect(() => {
		const job = props.revealJob();
		const loaded = job && jobs()?.[job];
		if (!job || !props.connected) {
			focusedJob = undefined;
			return;
		}
		queueMicrotask(() => {
			if (!mounted || props.revealJob() !== job || !props.connected) {
				return;
			}
			if (!dialog.open) {
				setOpened(true);
				dialog.showModal();
			}
			if (loaded && focusedJob !== job) {
				const row = [...dialog.querySelectorAll<HTMLElement>("[data-job]")].find(
					(row) => row.dataset.job === job,
				);
				row?.focus();
				focusedJob = job;
			}
		});
	});

	const ordered = () =>
		Object.entries(jobs() ?? {})
			.sort(
				([a, left], [b, right]) =>
					Number(needsAttention(right)) - Number(needsAttention(left)) || Number(b) - Number(a),
			)
			.map(([id]) => id);
	const count = () => Object.values(jobs() ?? {}).filter(needsAttention).length;
	const canJob = (id: string, kind: "cancel-job" | "acknowledge") => {
		const job = jobs()?.[id];
		return (
			props.connected &&
			!jobIssue() &&
			!pending() &&
			!unconfirmed().some((action) => action.kind === kind && action.id === id) &&
			(kind === "cancel-job" ? job?.state === "running" : job?.state === "interrupted" && !job.acknowledged)
		);
	};
	const canDelegate = () =>
		props.connected &&
		!delegateIssue() &&
		!pending() &&
		delegate() === "not-requested" &&
		!unconfirmed().some((action) => action.kind === "cancel-delegate");

	async function apply(action: Action) {
		if (action.kind === "cancel-delegate" ? !canDelegate() : !canJob(action.id, action.kind)) {
			return;
		}
		const chat = props.chat;
		setPending(action);
		setConsent(undefined);
		setRejected("");
		props.recovery.start(chat, action);
		try {
			const options = { post: true, signal: AbortSignal.timeout(5000) } as const;
			if (action.kind === "cancel-delegate") {
				const result = await props.api<DelegateCancellationStatus>(
					endpoint(chat, "/delegate-cancellation"),
					options,
				);
				if (mounted) {
					setDelegate(result.status);
				}
			} else {
				const result = await props.api<Job>(
					endpoint(chat, `/jobs/${action.id}/${action.kind === "cancel-job" ? "cancel" : "acknowledge"}`),
					options,
				);
				if (mounted) {
					setJobs((current) => ({ ...current, [action.id]: result }));
				}
			}
			props.recovery.resolve(chat, (record) => record === action);
		} catch (error) {
			if (definitelyRejected(error)) {
				props.recovery.resolve(chat, (record) => record === action);
				if (mounted) {
					setRejected(`Nest rejected the action for ${actionTarget(action)}.`);
				}
			}
			if (!mounted) {
				return;
			}
			if (action.kind === "cancel-delegate") {
				setDelegateIssue(true);
			} else {
				setJobIssue(true);
			}
		} finally {
			if (mounted) {
				setPending(undefined);
				if (opened()) {
					dialog.querySelector<HTMLButtonElement>(".work-close")?.focus();
				}
			}
		}
	}

	return (
		<Show
			when={
				opened() ||
				props.delegate ||
				props.revealJob() ||
				ordered().length > 0 ||
				jobIssue() ||
				unconfirmed().length
			}
		>
			<button
				type="button"
				ref={trigger}
				class="text-button work-trigger"
				aria-haspopup="dialog"
				title="Background work"
				aria-label="Background work"
				data-vim-hint="bg"
				aria-description={count() ? `${count()} jobs running or needing attention` : undefined}
				disabled={!props.connected}
				onClick={() => {
					setOpened(true);
					dialog.showModal();
				}}
			>
				<Activity size={15} aria-hidden="true" />
				<span>Background work</span>
				<Show when={count()}>{(value) => <b>{value()}</b>}</Show>
			</button>
			<dialog
				ref={dialog}
				class="project-dialog work-dialog"
				aria-labelledby="background-work-title"
				onClose={() => {
					setOpened(false);
					setConsent(undefined);
					props.clearReveal();
					if (returning) {
						returning = false;
						props.returnToSettlement();
					} else {
						trigger?.focus();
					}
				}}
			>
				<div class="dialog-title">
					<Activity size={18} aria-hidden="true" />
					<h2 id="background-work-title">Background work</h2>
					<button
						type="button"
						class="icon work-close"
						aria-label="Close background work"
						onClick={() => dialog.close()}
					>
						<X size={18} />
					</button>
				</div>
				<p>Only work from this conversation is shown.</p>
				<Show when={!props.connected || jobIssue() || delegateIssue()}>
					<p role="status">
						{!props.connected ? "Disconnected. Actions are unavailable." : "Could not verify current status."}
					</p>
					<Show when={props.connected}>
						<button type="button" class="text-button" onClick={() => refresh((value) => value + 1)}>
							Check status
						</button>
					</Show>
				</Show>
				<Show when={props.delegate}>
					<div class="work-row">
						<div>
							<strong>This delegate</strong>
							<small>{delegateLabel(delegate())}</small>
						</div>
						<Show when={delegate() === "not-requested"}>
							<button
								type="button"
								class="secondary"
								disabled={!canDelegate()}
								onClick={(event) => confirm({ kind: "cancel-delegate" }, event.currentTarget)}
							>
								Cancel delegate
							</button>
						</Show>
					</div>
				</Show>
				<Show when={props.revealJob() && jobs() && !jobs()?.[props.revealJob() ?? ""]}>
					<p role="status">The requested Bash job is not in the current list.</p>
				</Show>
				<div class="work-list" data-vim-scroll tabindex={-1} role="group" aria-label="Bash jobs">
					<For
						each={ordered()}
						fallback={
							<p>
								{jobIssue()
									? "Job list unavailable."
									: jobs()
										? "No handed-off Bash jobs."
										: "Checking for Bash jobs…"}
							</p>
						}
					>
						{(id) => (
							<Show when={jobs()?.[id]}>
								{(job) => (
									<div
										class="work-row"
										classList={{ "work-target": props.revealJob() === id }}
										data-job={id}
										tabindex={-1}
									>
										<div>
											<strong>Bash job #{id}</strong>
											<small>{jobLabel(job())}</small>
										</div>
										<Show when={job().state === "running"}>
											<button
												type="button"
												class="secondary"
												aria-label={`Stop Bash job ${id}`}
												disabled={!canJob(id, "cancel-job")}
												onClick={(event) => confirm({ kind: "cancel-job", id }, event.currentTarget)}
											>
												Stop job
											</button>
										</Show>
										<Show when={canAcknowledge(job())}>
											<button
												type="button"
												class="secondary"
												aria-label={`Acknowledge Bash job ${id}`}
												disabled={!canJob(id, "acknowledge")}
												onClick={(event) => confirm({ kind: "acknowledge", id }, event.currentTarget)}
											>
												Acknowledge
											</button>
										</Show>
									</div>
								)}
							</Show>
						)}
					</For>
				</div>
				<Show when={consent()} keyed>
					{(action) => (
						<div class="work-confirm">
							<p id="background-work-warning">
								{action.kind === "cancel-delegate"
									? "Cancel this delegate and all its descendants? This cancels their active work, queued prompts, and background jobs. They won’t accept new work."
									: action.kind === "cancel-job"
										? `Stop Bash job #${action.id}? Other jobs and the current turn are not stopped.`
										: `Acknowledge Bash job #${action.id}? Check your workspace first: the process may still be running. Acknowledging does not stop it or release the checkout.`}
							</p>
							<div class="dialog-buttons">
								<button
									type="button"
									class="secondary"
									aria-describedby="background-work-warning"
									ref={(button) => queueMicrotask(() => button.focus())}
									onClick={dismissConfirmation}
								>
									Go back
								</button>
								<button
									type="button"
									class="secondary"
									aria-describedby="background-work-warning"
									disabled={
										action.kind === "cancel-delegate" ? !canDelegate() : !canJob(action.id, action.kind)
									}
									onClick={() => void apply(action)}
								>
									{action.kind === "acknowledge"
										? "Acknowledge interruption"
										: action.kind === "cancel-job"
											? "Confirm stop"
											: "Confirm cancellation"}
								</button>
							</div>
						</div>
					)}
				</Show>
				<Show when={pending()}>
					<p role="status">Waiting for Nest…</p>
				</Show>
				<For each={unconfirmed().filter((action) => action !== pending())}>
					{(action) => (
						<p role="alert">
							Action not confirmed for {actionTarget(action)}. Checking status without resending.
						</p>
					)}
				</For>
				<Show when={rejected()}>{(message) => <p role="alert">{message()}</p>}</Show>
				<Show when={props.revealJob()}>
					<div class="dialog-buttons">
						<button
							type="button"
							class="secondary"
							onClick={() => {
								returning = true;
								dialog.close();
							}}
						>
							Back to settlement
						</button>
					</div>
				</Show>
			</dialog>
		</Show>
	);
}

function actionTarget(action: Action) {
	return action.kind === "cancel-delegate" ? "this delegate" : `Bash job #${action.id}`;
}

function jobActionObserved(action: JobAction, job: Job | undefined) {
	return (
		job !== undefined &&
		(action.kind === "cancel-job"
			? job.state !== "running"
			: job.state === "interrupted" && job.acknowledged === true)
	);
}

function canAcknowledge(job: Job) {
	return job.state === "interrupted" && !job.acknowledged;
}

function needsAttention(job: Job) {
	return job.state === "running" || canAcknowledge(job);
}

function jobLabel(job: Job) {
	switch (job.state) {
		case "running":
			return "Running";
		case "completed":
			return job.exitCode === 0 ? "Completed" : `Failed · exit ${job.exitCode}`;
		case "failed":
			return "Failed";
		case "cancelled":
			return "Cancelled";
		case "interrupted":
			return job.acknowledged ? "Interrupted · acknowledged" : "Interrupted · process may still be running";
	}
}

function delegateLabel(status: DelegateCancellationStatus["status"] | undefined) {
	switch (status) {
		case "not-requested":
			return "Cancellation not requested";
		case "draining":
			return "Cancellation in progress";
		case "cancelled":
			return "Cancelled";
		case "failed":
			return "Cancellation did not finish";
		default:
			return "Checking cancellation status…";
	}
}
