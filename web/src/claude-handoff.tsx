// Review and send an explicit Claude Code turn in the currently verified branch.
import { createEffect, createResource, createSignal, onCleanup, Show } from "solid-js";
import { ApiError, definitelyRejected, endpoint } from "./api.ts";
import type { MachineClient } from "./api.ts";
import type { branchAdmission } from "./admission.ts";

type Approved = { approval: string; model: string; text: string };
type Preview = Omit<Approved, "text"> & {
	checkout: string;
	history: string;
	active?: string;
	interrupted?: string;
};
type Receipt = {
	status: "queued" | "running" | "completed" | "interrupted" | "cancelled" | "failed";
	reason?: string;
	entry?: number;
	acknowledged?: true;
};

export function ClaudeHandoff(props: {
	client: MachineClient;
	chat: number;
	admission: ReturnType<typeof branchAdmission>;
	available: () => boolean;
	connected: () => boolean;
	text: () => string;
	consume: (original: string) => void;
	busy: (blocking: boolean) => void;
}) {
	const path = endpoint(props.chat, "/claude-code");
	const key = `${props.client.scope}:claude-code:${props.chat}`;
	const [id, setId] = createSignal(sessionStorage.getItem(key) ?? undefined);
	const [receipt, setReceipt] = createSignal<Receipt>();
	const [issue, setIssue] = createSignal("");
	const [loading, setLoading] = createSignal(false);
	const [placing, setPlacing] = createSignal(false);
	const [review, setReview] = createSignal<{ preview: Preview; text: string }>();
	const [capable] = createResource(
		() => props.connected() && path,
		async (route) => {
			try {
				return await props.client.api<{ model: string }>(`${route}?capability=1`, {
					signal: AbortSignal.timeout(4000),
				});
			} catch {
				return undefined;
			}
		},
	);
	let dialog!: HTMLDialogElement;
	let trigger!: HTMLButtonElement;
	const life = new AbortController();
	let reading = false;
	const pending = () =>
		receipt()?.status === "running" || receipt()?.status === "queued" || (!!id() && !receipt());
	const lost = () =>
		receipt()?.status === "interrupted" && receipt()?.reason === "lost-launcher" && !receipt()?.acknowledged;
	const approved = () => {
		const request = id();
		return request ? readApproved(localStorage.getItem(`${key}:${request}`)) : undefined;
	};
	createEffect(() => props.busy(placing() || pending()));
	createEffect(() => {
		const holder = props.admission.holder();
		if (holder?.operation === "claude-code" && holder.requestId !== id() && !pending()) {
			track(holder.requestId);
		}
	});
	createEffect(() => {
		if (!id() || !props.connected() || !pending()) {
			return;
		}
		void check();
		const timer = setInterval(() => void check(), 1000);
		onCleanup(() => clearInterval(timer));
	});
	onCleanup(() => life.abort());

	function stillCurrent(request: string) {
		return !life.signal.aborted && id() === request && props.connected();
	}

	async function check() {
		const current = id();
		if (!current || reading || placing() || !props.connected()) {
			return;
		}
		reading = true;
		try {
			const next = await props.client.api<Receipt>(`${path}?requestId=${encodeURIComponent(current)}`, {
				signal: AbortSignal.timeout(4000),
			});
			if (stillCurrent(current)) {
				record(current, next);
			}
		} catch {
			if (stillCurrent(current) && !placing() && pending()) {
				setIssue("Status is not confirmed. Nest will not automatically resend the request.");
			}
		} finally {
			reading = false;
		}
	}

	function record(request: string, value: Receipt) {
		if (
			(receipt() && !pending() && (value.status === "queued" || value.status === "running")) ||
			(receipt()?.status === "running" && value.status === "queued") ||
			(receipt()?.acknowledged && value.status === "interrupted" && !value.acknowledged)
		) {
			return;
		}
		setReceipt(value);
		void props.admission.settle(request);
		setIssue(
			value.status === "failed"
				? failureMessage(value.reason)
				: value.status === "interrupted"
					? value.reason === "lost-launcher" && !value.acknowledged
						? "The launcher was lost. Claude Code may still be running."
						: "Interrupted. Check the checkout before retrying."
					: "",
		);
		const payloadKey = `${key}:${request}`;
		localStorage.removeItem(payloadKey);
		if (!pending()) {
			const original = readApproved(sessionStorage.getItem(payloadKey));
			if (original && value.entry !== undefined) {
				props.consume(original.text);
			}
			sessionStorage.removeItem(payloadKey);
		}
	}

	async function open() {
		if (!props.available() || pending() || loading()) {
			return;
		}
		const text = props.text();
		setLoading(true);
		setIssue("");
		try {
			const preview = await props.client.api<Preview>(path, { signal: AbortSignal.timeout(4000) });
			if (life.signal.aborted || !props.available() || props.text() !== text) {
				return;
			}
			const existing = preview.interrupted ?? preview.active;
			if (existing) {
				track(existing);
				return;
			}
			setReview({ preview, text });
			dialog.showModal();
		} catch {
			if (!life.signal.aborted) {
				setIssue("Could not load a handoff for this checkout.");
			}
		} finally {
			if (!life.signal.aborted) {
				setLoading(false);
			}
		}
	}

	function track(request: string) {
		sessionStorage.setItem(key, request);
		setReceipt(undefined);
		setId(request);
	}

	async function confirm() {
		const current = review();
		if (!current || !props.available() || props.text() !== current.text || placing()) {
			return;
		}
		const { approval, model } = current.preview;
		await post(crypto.randomUUID(), { approval, model, text: current.text }, "first");
	}

	async function post(request: string, body: Approved, attempt: "first" | "retry") {
		if (!props.connected() || placing()) {
			return;
		}
		setPlacing(true);
		try {
			const reserved = await props.admission.reserve(
				{ operation: "claude-code", requestId: request },
				() => {
					// Store the approval and draft, not the excerpts. Every tab can recover the same request ID.
					const payload = JSON.stringify(body);
					if (attempt === "first") {
						sessionStorage.setItem(`${key}:${request}`, payload);
					}
					localStorage.setItem(`${key}:${request}`, payload);
					track(request);
				},
				life.signal,
			);
			if (!reserved) {
				setIssue("An earlier write still needs a receipt.");
				return;
			}
			if (life.signal.aborted || !props.connected()) {
				return;
			}
			if (dialog.open) {
				dialog.close();
			}
			const value = await props.client.api<Receipt>(`${path}?requestId=${encodeURIComponent(request)}`, {
				post: true,
				signal: AbortSignal.timeout(6000),
				body,
			});
			if (stillCurrent(request)) {
				record(request, value);
			}
		} catch (error) {
			if (attempt === "first" && definitelyRejected(error) && stillCurrent(request)) {
				await props.admission.settle(request);
				if (!stillCurrent(request)) {
					return;
				}
				forget();
				setIssue(error instanceof ApiError ? error.message : "Claude Code request rejected.");
			}
		} finally {
			if (!life.signal.aborted) {
				setPlacing(false);
				void check();
			}
		}
	}

	function forget() {
		const request = id();
		if (request) {
			localStorage.removeItem(`${key}:${request}`);
			sessionStorage.removeItem(`${key}:${request}`);
		}
		sessionStorage.removeItem(key);
		setId(undefined);
		setReceipt(undefined);
		setIssue("");
	}

	async function change(action: "stop" | "acknowledge") {
		const request = id();
		if (!request || !props.connected() || placing() || (action === "stop" ? !pending() : !lost())) {
			return;
		}
		try {
			const result = await props.client.api<Receipt>(
				`${path}?requestId=${encodeURIComponent(request)}&${action}=1`,
				{
					post: true,
					signal: AbortSignal.timeout(5000),
				},
			);
			if (stillCurrent(request)) {
				record(request, result);
			}
		} catch {
			if (stillCurrent(request)) {
				setIssue("The change is not confirmed. Check this run’s status.");
			}
		}
	}

	return (
		<Show when={capable() || id()}>
			<div class="claude-handoff" data-vim-action={id()}>
				<Show when={capable()}>
					<button
						class="text-button"
						type="button"
						ref={trigger}
						disabled={
							!props.available() ||
							pending() ||
							loading() ||
							!props.text().trim() ||
							props.text().length > 6000
						}
						data-vim-hint="cc"
						onClick={() => void open()}
					>
						Run in Claude Code
					</button>
				</Show>
				<Show when={id()}>
					<span role="status">
						{receipt() ? `Claude Code · ${receipt()?.status}` : "Checking Claude Code delivery…"}
					</span>
					<Show
						when={pending()}
						fallback={
							<Show
								when={lost()}
								fallback={
									<button type="button" class="text-button" onClick={forget}>
										Dismiss
									</button>
								}
							>
								<button
									type="button"
									class="text-button"
									disabled={!props.connected()}
									onClick={() => void change("acknowledge")}
								>
									I checked the checkout
								</button>
							</Show>
						}
					>
						<Show
							when={receipt()}
							fallback={
								<>
									<button
										type="button"
										class="text-button"
										disabled={!props.connected() || placing()}
										onClick={() => void check()}
									>
										Check status
									</button>
									<Show when={approved()}>
										{(body) => (
											<button
												type="button"
												class="text-button"
												disabled={!props.connected() || placing() || !issue()}
												onClick={() => {
													const request = id();
													if (request) {
														void post(request, body(), "retry");
													}
												}}
											>
												Retry same request
											</button>
										)}
									</Show>
									<button
										type="button"
										class="text-button"
										disabled={!props.connected() || placing() || !issue()}
										onClick={() => void change("stop")}
									>
										Cancel this request
									</button>
								</>
							}
						>
							<button
								type="button"
								class="text-button"
								disabled={!props.connected()}
								onClick={() => void change("stop")}
							>
								Stop Claude Code
							</button>
						</Show>
					</Show>
				</Show>
				<Show when={issue()}>
					<p role="status">{issue()}</p>
				</Show>
			</div>
			<dialog
				class="work-dialog project-dialog claude-dialog"
				ref={dialog}
				aria-label="Review Claude Code handoff"
				onClose={() => {
					setReview(undefined);
					trigger?.focus();
				}}
			>
				<Show when={review()}>
					{(current) => (
						<>
							<h2>Review Claude Code handoff</h2>
							<p class="claude-destination">
								{current().preview.model} · {current().preview.checkout}
							</p>
							<p>
								Nest sends the request and excerpts below. Claude Code can also read or search files and send
								their contents to its model. Its native settings, hooks, permissions, and billing apply. This
								is not a sandbox.
							</p>
							<h3>Your request</h3>
							<div
								class="plain claude-preview-text"
								data-vim-scroll
								tabindex={-1}
								role="group"
								aria-label="Prompt to send"
							>
								{current().text}
							</div>
							<h3>Recent conversation excerpts</h3>
							<div
								class="plain claude-preview-text"
								data-vim-scroll
								tabindex={-1}
								role="group"
								aria-label="Branch context to send"
							>
								{current().preview.history || "No prior text will be sent."}
							</div>
							<div class="dialog-buttons">
								<button type="button" class="secondary" autofocus onClick={() => dialog.close()}>
									Go back
								</button>
								<button
									type="button"
									class="primary"
									disabled={!props.available() || current().text !== props.text() || placing()}
									data-vim-hint="cf"
									data-vim-action={current().preview.approval}
									onClick={() => void confirm()}
								>
									Send to Claude Code
								</button>
							</div>
						</>
					)}
				</Show>
			</dialog>
		</Show>
	);
}

function readApproved(payload: string | null): Approved | undefined {
	try {
		const value: unknown = JSON.parse(payload ?? "null");
		if (
			value &&
			typeof value === "object" &&
			"approval" in value &&
			"model" in value &&
			"text" in value &&
			typeof value.approval === "string" &&
			typeof value.model === "string" &&
			typeof value.text === "string"
		) {
			return { approval: value.approval, model: value.model, text: value.text };
		}
	} catch {
		/* Treat browser storage as untrusted input. */
	}
}

function failureMessage(reason: string | undefined) {
	switch (reason) {
		case "stale-handoff":
			return "The branch changed. Review the current handoff before sending it again.";
		case "checkout-claimed":
			return "Another session holds this checkout. Nothing was sent.";
		case "claude-unavailable":
			return "The configured Claude Code route changed. Nothing was sent.";
		default:
			return "Claude Code did not complete. Check native sign-in and model access.";
	}
}
