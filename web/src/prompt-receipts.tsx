import X from "lucide-solid/icons/x";
import { createMemo, For, Show } from "solid-js";
import type { openConversation } from "./conversation.ts";

export function PromptReceipts(props: {
	conversation: ReturnType<typeof openConversation>;
	receipts: ReturnType<ReturnType<typeof openConversation>["pending"]>;
	connected: boolean;
	canRetry: (draft: ReturnType<ReturnType<typeof openConversation>["pending"]>[number]) => boolean;
	focusEditor: () => void;
	action: (run: () => Promise<void>) => Promise<void>;
}) {
	const byId = createMemo(() => new Map(props.receipts.toReversed().map((item) => [item.id, item])));
	const ids = createMemo(() => [...byId().keys()]);
	return (
		<Show when={ids().length > 0}>
			<div class="receipt-heading">
				<span>
					Prompt receipts <b>{ids().length}</b>
				</span>
				<button
					type="button"
					class="text-button"
					disabled={!props.connected}
					onClick={() => {
						props.focusEditor();
						props.conversation.reconcile();
					}}
				>
					Refresh
				</button>
			</div>
			<section class="receipt-stack" data-vim-scroll aria-label="Prompt receipts" tabindex={0}>
				<For each={ids()}>
					{(id) => {
						const draft = () => byId().get(id);
						const queued = () => draft()?.receipt?.state === "queued";
						const enabled = () => {
							const saved = draft();
							return saved !== undefined && props.canRetry(saved);
						};
						const excerpt = () => draft()?.text.slice(0, 70) ?? "";
						return (
							<div class="queue">
								<div>
									<strong>
										{draft()?.receipt?.state ?? (draft()?.rejected ? "Rejected" : "Unconfirmed")}
									</strong>
									<span title={draft()?.text}>{draft()?.text}</span>
									<Show when={draft()?.error || draft()?.receipt?.reason}>
										<small>{draft()?.error ?? draft()?.receipt?.reason}</small>
									</Show>
								</div>
								<Show
									when={queued()}
									fallback={
										<>
											<Show when={!draft()?.receipt && draft()?.error && !draft()?.rejected}>
												<button
													type="button"
													class="text-button"
													disabled={!enabled()}
													aria-label={`Retry: ${excerpt()}`}
													onClick={() =>
														void props.action(async () => {
															const saved = draft();
															if (saved) {
																props.focusEditor();
																await props.conversation.send(saved);
															}
														})
													}
												>
													Retry
												</button>
											</Show>
											<Show
												when={
													(draft()?.receipt && draft()?.receipt?.state !== "running") || draft()?.rejected
												}
											>
												<button
													type="button"
													class="text-button"
													aria-label={`Add to draft: ${excerpt()}`}
													onClick={() => {
														const text = props.conversation.text();
														const value = draft()?.text;
														if (value && text.trim() !== value.trim()) {
															props.conversation.changeText(text.trim() ? `${text}\n\n${value}` : value);
														}
														props.focusEditor();
													}}
												>
													Add to draft
												</button>
												<button
													type="button"
													class="icon"
													aria-label={`Dismiss receipt: ${excerpt()}`}
													onClick={() => {
														props.focusEditor();
														props.conversation.forget(id);
													}}
												>
													<X size={14} />
												</button>
											</Show>
										</>
									}
								>
									<button
										type="button"
										class="text-button"
										aria-label={`Withdraw: ${excerpt()}`}
										disabled={!props.connected || props.conversation.withdrawing().has(id)}
										onClick={() => void props.action(() => props.conversation.withdraw(id))}
									>
										Withdraw
									</button>
								</Show>
							</div>
						);
					}}
				</For>
			</section>
		</Show>
	);
}
