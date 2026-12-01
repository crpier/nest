import FolderGit2 from "lucide-solid/icons/folder-git-2";
import X from "lucide-solid/icons/x";
import { onMount, Show } from "solid-js";

export function ProjectPicker(props: {
	machine: string;
	checkout: string;
	busy: boolean;
	error: string;
	close: () => void;
	recoverCheckout?: string;
	recoverRequest?: string;
	select: (checkout: string, operation: "list" | "create" | "recover") => void;
}) {
	let dialog!: HTMLDialogElement;
	let input!: HTMLInputElement;
	onMount(() => {
		dialog.showModal();
		input.focus();
	});
	return (
		<dialog class="project-dialog" ref={dialog} aria-labelledby="project-dialog-title" onClose={props.close}>
			<div class="dialog-title">
				<FolderGit2 size={20} />
				<h2 id="project-dialog-title">Open a project</h2>
				<button type="button" class="icon" aria-label="Close" onClick={() => dialog.close()}>
					<X size={18} />
				</button>
			</div>
			<p>
				Attach to a Git checkout on <strong>{props.machine}</strong>. Existing sessions keep their original
				checkout.
			</p>
			<Show when={props.recoverCheckout}>
				{(checkout) => (
					<div class="creation-recovery">
						<p>
							Unconfirmed session creation in <code>{checkout()}</code>
						</p>
						<button
							type="button"
							class="secondary"
							data-vim-hint="rc"
							data-vim-action={props.recoverRequest}
							disabled={props.busy}
							onClick={() => props.select(checkout(), "recover")}
						>
							Recover session creation
						</button>
					</div>
				)}
			</Show>
			<span class="sr-only" role="status">
				{props.busy ? "Contacting Nest" : ""}
			</span>
			<form
				onSubmit={(event) => {
					event.preventDefault();
					props.select(input.value.trim(), "list");
				}}
			>
				<label for="checkout">Absolute checkout path</label>
				<input
					id="checkout"
					data-vim-hint="pa"
					ref={input}
					value={props.checkout}
					disabled={props.busy}
					placeholder="/home/you/projects/repository"
					required
				/>
				<Show when={props.error}>
					<p class="danger" role="alert">
						{props.error}
					</p>
				</Show>
				<div class="dialog-buttons">
					<button
						data-vim-hint="ns"
						disabled={props.busy || !!props.recoverCheckout}
						type="button"
						class="secondary"
						onClick={() => {
							if (input.reportValidity()) {
								props.select(input.value.trim(), "create");
							}
						}}
					>
						New session
					</button>
					<button data-vim-hint="op" disabled={props.busy} type="submit" class="primary">
						Open project
					</button>
				</div>
			</form>
		</dialog>
	);
}
