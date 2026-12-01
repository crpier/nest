import X from "lucide-solid/icons/x";
import { Show } from "solid-js";
import type { branchForks } from "./forks.ts";

export function ForkStatus(props: {
	forks: ReturnType<typeof branchForks>;
	connected: boolean;
	message: string;
	focusEditor: () => void;
	open: (id: number) => void;
}) {
	let controls!: HTMLDivElement;
	let openBranch: HTMLButtonElement | undefined;
	let checkStatus: HTMLButtonElement | undefined;
	let dismissStatus: HTMLButtonElement | undefined;
	const outcome = () => props.forks.receipt()?.status;
	const disabled = () => props.forks.working() || !props.connected;
	async function recover(lookup: () => Promise<void>) {
		const active = document.activeElement;
		let movedAway = active === null || !controls.contains(active);
		const observe = () => {
			if (!controls.contains(document.activeElement)) {
				movedAway = true;
			}
		};
		document.addEventListener("focusin", observe);
		try {
			await lookup();
			if (!movedAway && controls.isConnected) {
				(outcome() === "forked"
					? openBranch
					: outcome() === "cancelled"
						? dismissStatus
						: checkStatus
				)?.focus();
			}
		} finally {
			document.removeEventListener("focusin", observe);
		}
	}

	return (
		<div ref={controls} data-vim-action={props.forks.intent()?.id}>
			<Show
				when={props.forks.intent() || props.forks.error()}
				fallback={
					<Show when={props.forks.hasSaved()}>
						<div class="notice">
							<button
								type="button"
								class="text-button"
								disabled={!props.connected}
								onClick={() => void recover(props.forks.recoverSaved)}
							>
								Recover saved fork
							</button>
						</div>
					</Show>
				}
			>
				<div class="notice">
					<span>{props.message}</span>
					<Show when={outcome() === "forked"}>
						<button
							ref={openBranch}
							type="button"
							class="text-button"
							onClick={() => {
								const result = props.forks.receipt();
								if (result?.status === "forked") {
									props.forks.clear();
									props.open(result.branch);
								}
							}}
						>
							Open branch
						</button>
					</Show>
					<Show when={props.forks.intent() && (!outcome() || outcome() === "queued")}>
						<button
							type="button"
							class="text-button"
							disabled={disabled()}
							ref={checkStatus}
							onClick={() => void recover(props.forks.recover)}
						>
							Check status
						</button>
						<Show
							when={outcome() === "queued"}
							fallback={
								<button
									type="button"
									class="text-button"
									disabled={disabled()}
									onClick={() => void props.forks.request()}
								>
									Retry same fork
								</button>
							}
						>
							<button
								type="button"
								class="text-button"
								disabled={disabled()}
								onClick={() => void props.forks.cancel()}
							>
								Cancel fork
							</button>
						</Show>
					</Show>
					<Show when={!props.forks.intent() || outcome() === "cancelled"}>
						<button
							ref={dismissStatus}
							type="button"
							aria-label="Dismiss fork status"
							class="icon"
							onClick={() => {
								props.focusEditor();
								props.forks.clear();
							}}
						>
							<X size={15} />
						</button>
					</Show>
				</div>
			</Show>
		</div>
	);
}
