import DOMPurify from "dompurify";
import { marked } from "marked";
import Check from "lucide-solid/icons/check";
import ChevronRight from "lucide-solid/icons/chevron-right";
import CircleAlert from "lucide-solid/icons/circle-alert";
import Code2 from "lucide-solid/icons/code-xml";
import GitBranch from "lucide-solid/icons/git-branch";
import Terminal from "lucide-solid/icons/terminal";
import { createMemo, For, Show } from "solid-js";
import { useContextMenu } from "./context-menu.tsx";
import type { MenuAction } from "./context-menu.tsx";
import type { Entry } from "./api.ts";

type Result = Extract<Entry["model"][number], { role: "toolResult" }>;

export function Markdown(props: { text: string }) {
	const content = createMemo(() =>
		DOMPurify.sanitize(marked.parse(props.text, { async: false, gfm: true }), {
			ALLOWED_TAGS: [
				"p",
				"strong",
				"em",
				"del",
				"ul",
				"ol",
				"li",
				"pre",
				"code",
				"blockquote",
				"h1",
				"h2",
				"h3",
				"h4",
				"hr",
				"table",
				"thead",
				"tbody",
				"tr",
				"td",
				"th",
				"br",
				"a",
			],
			ALLOWED_ATTR: ["href", "title"],
			ALLOW_DATA_ATTR: false,
			ALLOW_ARIA_ATTR: false,
			ALLOWED_URI_REGEXP: /^(?:https?:\/\/|mailto:)/i,
			ADD_ATTR: ["target", "rel"],
			RETURN_DOM_FRAGMENT: true,
		}),
	);
	return (
		<div class="markdown">
			{(() => {
				const fragment = content();
				for (const link of fragment.querySelectorAll("a")) {
					link.target = "_blank";
					link.rel = "noopener noreferrer";
				}
				for (const block of fragment.querySelectorAll("pre, table")) {
					const scroller = document.createElement("div");
					scroller.dataset.vimScroll = "";
					scroller.tabIndex = 0;
					scroller.setAttribute("role", "group");
					scroller.setAttribute("aria-label", block.tagName === "PRE" ? "Code block" : "Table");
					block.replaceWith(scroller);
					scroller.append(block);
				}
				return [...fragment.childNodes];
			})()}
		</div>
	);
}

export function Timeline(props: {
	entries: Array<Entry>;
	completed: ReadonlySet<number>;
	fork: (at: number) => void;
	forkDisabled: boolean;
	open: (id: number) => void;
}) {
	const context = useContextMenu();
	function showContext(entry: Entry, event: (MouseEvent | KeyboardEvent) & { currentTarget: HTMLElement }) {
		// A pointer event can originate from a text node rather than an element.
		// oxlint-disable-next-line @nkzw/no-instanceof
		const target = event.target instanceof Element ? event.target : event.currentTarget;
		if (
			event.type === "contextmenu" &&
			(target.closest("a, button, details, input, textarea, select, [contenteditable]") ||
				window.getSelection()?.isCollapsed === false)
		) {
			return;
		}
		context.open(event, "Message actions", () => {
			const text = messageText(entry, !!target.closest(".user-message"));
			const actions: Array<MenuAction> = [];
			if (text) {
				actions.push({
					label: "Copy message text",
					hint: "cp",
					run: () => context.copy(text, "Message text"),
				});
			}
			if (props.completed.has(entry.id) && !props.forkDisabled && !target.closest(".user-message")) {
				actions.push({
					label: "Fork here",
					hint: "fo",
					run: () => {
						if (props.completed.has(entry.id) && !props.forkDisabled) {
							props.fork(entry.id);
						}
					},
				});
			}
			return actions;
		});
	}
	const results = createMemo(() => {
		const map = new Map<string, Result>();
		for (const entry of props.entries) {
			for (const message of entry.model) {
				if (message.role === "toolResult") {
					map.set(message.toolCallId, message);
				}
			}
		}
		return map;
	});
	const displayed = createMemo(() =>
		props.entries.filter(
			(entry) => entry.claudeCode || entry.model.some(({ role }) => role !== "toolResult"),
		),
	);
	return (
		<For each={displayed()}>
			{(entry) => (
				<div
					class="entry"
					data-entry={entry.id}
					data-vim-message={entry.claudeCode ? undefined : ""}
					role={entry.claudeCode ? undefined : "group"}
					aria-label={
						entry.claudeCode
							? undefined
							: entry.model.some(({ role }) => role === "user")
								? "Prompt"
								: "Assistant message"
					}
					aria-keyshortcuts={entry.claudeCode ? undefined : "Shift+F10"}
					tabindex={entry.claudeCode ? undefined : -1}
					onKeyDown={(event) => {
						if (event.target === event.currentTarget) {
							showContext(entry, event);
						}
					}}
					onContextMenu={(event) => showContext(entry, event)}
				>
					<Show when={entry.claudeCode}>
						{(handoff) => <ClaudeTurn handoff={handoff()} actions={(event) => showContext(entry, event)} />}
					</Show>
					<For each={entry.model}>
						{(message) => {
							if (message.role === "toolResult") {
								return null;
							}
							if (message.role === "user") {
								const text =
									typeof message.content === "string"
										? message.content
										: message.content.map((block) => block.text).join("\n");
								const kind = entry.goal
									? `Goal continuation · ${entry.goal.turn}`
									: entry.loop
										? "Scheduled prompt"
										: entry.mergeBack
											? "Branch summary"
											: null;
								return (
									<div class={kind ? "passive" : "user-message"}>
										<span class="message-label">{kind ?? "You"}</span>
										<div class="plain">{text}</div>
										<For each={entry.citations}>{(citation) => <blockquote>{citation.text}</blockquote>}</For>
										<Show when={entry.mergeBack}>
											{(merge) => (
												<button type="button" class="text-button" onClick={() => props.open(merge().source)}>
													Open source branch <ChevronRight size={13} />
												</button>
											)}
										</Show>
									</div>
								);
							}
							return (
								<div class="assistant-message">
									<For each={message.content}>
										{(block) =>
											block.type === "text" ? (
												<Markdown text={block.text} />
											) : (
												<Tool name={block.name} result={results().get(block.id)} />
											)
										}
									</For>
								</div>
							);
						}}
					</For>
					<Show when={props.completed.has(entry.id)}>
						<div class="entry-actions">
							<button
								type="button"
								class="text-button"
								disabled={props.forkDisabled}
								aria-keyshortcuts="Shift+F10"
								onKeyDown={(event) => showContext(entry, event)}
								onClick={() => props.fork(entry.id)}
							>
								<GitBranch size={13} /> Fork here
							</button>
						</div>
					</Show>
				</div>
			)}
		</For>
	);
}

function messageText(entry: Entry, user: boolean) {
	const handoff = entry.claudeCode;
	if (handoff) {
		return user ? handoff.text : handoff.outcome.status === "completed" ? handoff.outcome.answer : "";
	}
	return entry.model
		.flatMap((message) => {
			if (message.role === "toolResult") {
				return [];
			}
			return typeof message.content === "string"
				? [message.content]
				: message.content.flatMap((block) => (block.type === "text" ? [block.text] : []));
		})
		.join("\n\n");
}

function ClaudeTurn(props: {
	handoff: NonNullable<Entry["claudeCode"]>;
	actions: (event: KeyboardEvent & { currentTarget: HTMLElement }) => void;
}) {
	const outcome = () => props.handoff.outcome;
	const answer = () => {
		const result = outcome();
		return result.status === "completed" ? result : undefined;
	};
	const usage = () => {
		const result = outcome();
		return result.status === "interrupted" ? undefined : result.usage;
	};
	const denials = () => {
		const result = outcome();
		return result.status === "interrupted" ? undefined : result.permissionDenials;
	};
	return (
		<>
			<div
				class="user-message"
				data-vim-message
				role="group"
				aria-label="Claude Code request"
				aria-keyshortcuts="Shift+F10"
				tabindex={-1}
				onKeyDown={props.actions}
			>
				<span class="message-label">You · Claude Code</span>
				<div class="plain">{props.handoff.text}</div>
			</div>
			<div
				class="assistant-message"
				data-vim-message
				role="group"
				aria-label="Claude Code answer"
				aria-keyshortcuts="Shift+F10"
				tabindex={-1}
				onKeyDown={(event) => {
					if (event.target === event.currentTarget) {
						props.actions(event);
					}
				}}
			>
				<span class="message-label">Claude Code · {props.handoff.model}</span>
				<Show
					when={answer()}
					fallback={
						<p>
							{outcome().status === "interrupted"
								? "Interrupted. Check the checkout before retrying."
								: "Claude Code did not complete."}
						</p>
					}
				>
					{(completed) => (
						<>
							<Markdown text={completed().answer} />
							<Show when={completed().truncated}>
								<p>Answer shortened.</p>
							</Show>
						</>
					)}
				</Show>
				<Show when={denials()}>
					{(count) => (
						<p>
							{count()} tool permission {count() === 1 ? "denial" : "denials"}
						</p>
					)}
				</Show>
				<Show when={usage()}>
					{(tokens) => (
						<details>
							<summary>Reported tokens</summary>
							<p>
								{tokens().totalInput.toLocaleString()} input · {tokens().cacheRead.toLocaleString()} cache
								read · {tokens().cacheWrite.toLocaleString()} cache write ·{" "}
								{tokens().uncachedInput.toLocaleString()} uncached · {tokens().output.toLocaleString()} output
							</p>
						</details>
					)}
				</Show>
			</div>
		</>
	);
}

function Tool(props: { name: string; result?: Result }) {
	return (
		<details class="tool">
			<summary>
				<ChevronRight size={14} />
				{props.name === "bash" ? <Terminal size={15} /> : <Code2 size={15} />}
				<span>{props.name}</span>
				<Show when={props.result} fallback={<span class="tool-state">Waiting for result</span>}>
					<Show when={props.result?.isError} fallback={<Check class="success" size={15} />}>
						<CircleAlert class="danger" size={15} />
					</Show>
					<span class="sr-only">{props.result?.isError ? "Failed" : "Completed"}</span>
				</Show>
			</summary>
			<pre data-vim-scroll tabindex={-1} aria-label="Tool output">
				{props.result?.content.map((block) => block.text).join("\n") || "No output yet"}
				{props.result?.truncated ? "\n[Output truncated]" : ""}
			</pre>
		</details>
	);
}
