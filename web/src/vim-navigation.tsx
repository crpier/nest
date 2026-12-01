// Navigate Nest's rendered controls with Vim keys without creating a second action path.
import { createContext, createMemo, createSignal, For, onCleanup, onMount, Show, useContext } from "solid-js";
import type { ParentProps } from "solid-js";
import { Portal } from "solid-js/web";

const preference = "nest:vim-navigation";
const controls =
	"button, a[href], input, textarea, select, summary, [contenteditable], [tabindex], [data-vim-scroll]";
const editing =
	"input:not([type=button]):not([type=checkbox]):not([type=radio]):not([type=submit]), textarea, select, [contenteditable]:not([contenteditable=false])";
const Vim = createContext<{ enabled: () => boolean; help: () => void }>();

function usableKey(event: KeyboardEvent) {
	return !event.defaultPrevented && !event.isComposing && event.keyCode !== 229;
}

/** Ignore composition, browser shortcuts, and already handled keys. */
export function isPlainVimKey(event: KeyboardEvent) {
	return usableKey(event) && !event.ctrlKey && !event.altKey && !event.metaKey;
}

/** Read Vim mode and open its help from an existing view. */
export function useVimNavigation() {
	const vim = useContext(Vim);
	if (!vim) {
		throw new Error("Vim navigation requires a VimNavigation provider");
	}
	return vim;
}

function eligible(node: HTMLElement) {
	return (
		node.getClientRects().length > 0 &&
		getComputedStyle(node).visibility === "visible" &&
		!node.closest("[inert], [hidden], [aria-hidden=true]") &&
		!node.matches(":disabled, [aria-disabled=true]") &&
		!insideClosedDetails(node)
	);
}

function insideClosedDetails(node: HTMLElement) {
	const closed = "details:not([open])";
	for (
		let details = node.closest(closed);
		details;
		details = details.parentElement?.closest(closed) ?? null
	) {
		// Chromium can return layout bounds for a hidden detail body that cannot receive focus.
		if (!details.querySelector(":scope > summary")?.contains(node)) {
			return true;
		}
	}
	return false;
}

function candidates(root: ParentNode, selector = controls) {
	return [...root.querySelectorAll<HTMLElement>(selector)].filter(eligible);
}

function targetBounds(node: HTMLElement) {
	const rect = node.getBoundingClientRect();
	let top = Math.max(0, rect.top),
		left = Math.max(0, rect.left);
	let bottom = Math.min(innerHeight, rect.bottom),
		right = Math.min(innerWidth, rect.right);
	for (let parent = node.parentElement; parent && parent !== document.body; parent = parent.parentElement) {
		const style = getComputedStyle(parent);
		const clip = parent.getBoundingClientRect();
		if (style.overflowX !== "visible") {
			left = Math.max(left, clip.left);
			right = Math.min(right, clip.right);
		}
		if (style.overflowY !== "visible") {
			top = Math.max(top, clip.top);
			bottom = Math.min(bottom, clip.bottom);
		}
	}
	return right > left && bottom > top ? { left, top } : undefined;
}

type Hint = { target: HTMLElement; label: string; identity: string };
type Point = { left: number; top: number };

function fixedHints(targets: Array<HTMLElement>): Array<Hint> {
	const labels = new Map<string, Hint | undefined>();
	for (const target of targets) {
		const label = target.dataset.vimHint;
		if (label) {
			// An ambiguous label must never choose a target based on visibility order.
			labels.set(label, labels.has(label) ? undefined : { target, label, identity: targetIdentity(target) });
		}
	}
	return [...labels.values()].filter((item) => item !== undefined);
}

function visibleHints(targets: Array<HTMLElement>): Array<Hint> {
	const width = String(targets.length).length;
	return targets.map((target, index) => ({
		target,
		label: String(index + 1).padStart(width, "0"),
		identity: targetIdentity(target),
	}));
}

function hintPositions(items: Array<Hint>) {
	const placed = new Map<string, { anchor: Point; point: Point }>();
	const occupied: Array<Point> = [];
	const width = (items[0]?.label.length ?? 1) * 9 + 12;
	const height = 22;
	for (const item of items) {
		const anchor = eligible(item.target) ? targetBounds(item.target) : undefined;
		if (!anchor) {
			continue;
		}
		let left = Math.min(innerWidth - width, anchor.left);
		let top = Math.min(innerHeight - height, anchor.top);
		// Neighboring controls can start at the same pixel (for example a list and its first row).
		while (
			occupied.some((point) => Math.abs(point.left - left) < width && Math.abs(point.top - top) < height)
		) {
			left += width;
			if (left + width > innerWidth) {
				left = 0;
				top += height;
				if (top + height > innerHeight) {
					break;
				}
			}
		}
		const point = { left, top };
		occupied.push(point);
		placed.set(item.label, { anchor, point });
	}
	return placed;
}
type Hints = { scope: HTMLElement; items: Array<Hint>; mount: HTMLElement; view?: string };
type Selection = { item: Hint; scope: HTMLElement; view?: string };

function viewIdentity() {
	return document.querySelector<HTMLElement>("[data-vim-view]")?.dataset.vimView;
}

function targetIdentity(target: HTMLElement) {
	// Controls rendered in place can change what Enter means without replacing their DOM node.
	const identity = [
		target.getAttribute("aria-label"),
		target.getAttribute("aria-expanded"),
		target.getAttribute("href"),
		target.getAttribute("readonly"),
		target.matches("button, a, summary") ? target.textContent : null,
	];
	const selector = "[data-vim-action]";
	for (
		let action = target.closest(selector);
		action;
		action = action.parentElement?.closest(selector) ?? null
	) {
		identity.push(action.getAttribute("data-vim-action"));
	}
	return JSON.stringify(identity);
}

function sameSelection(selection: Selection, node: HTMLElement, root: HTMLElement) {
	return (
		selection.item.target === node &&
		selection.scope === root &&
		eligible(node) &&
		selection.view === viewIdentity() &&
		selection.item.identity === targetIdentity(node)
	);
}

const focus = (node: HTMLElement) => node.focus();

function active() {
	return document.querySelector<HTMLElement>(":focus") ?? document.body;
}

function topLayer(node: HTMLElement) {
	return (
		node.closest<HTMLElement>("dialog:modal, .context-menu") ??
		[...document.querySelectorAll<HTMLElement>("dialog:modal, .context-menu")].at(-1)
	);
}

function scope(node: HTMLElement) {
	const rail = document.querySelector<HTMLElement>(".rail:not([inert])");
	return (
		topLayer(node) ??
		(document.querySelector("main[inert]") && rail ? rail : document.querySelector<HTMLElement>(".shell")) ??
		document.body
	);
}

function jump(key: string) {
	const selector =
		key === "s"
			? ".rail"
			: key === "b"
				? "#selected-session-tree"
				: key === "t"
					? "[data-vim-transcript]"
					: undefined;
	if (key === "p") {
		const project = document.querySelector<HTMLElement>(".project-button");
		if (project?.closest("[inert]")) {
			document.querySelector<HTMLElement>("[data-vim-rail-toggle]")?.click();
		}
		queueMicrotask(() => {
			if (project && eligible(project)) {
				project.click();
			}
		});
		return;
	}
	if (!selector) {
		return;
	}
	if (key !== "t" && document.querySelector(".rail[inert]")) {
		document.querySelector<HTMLElement>("[data-vim-rail-toggle]")?.click();
	} else if (key === "t" && document.querySelector("main[inert]")) {
		document.querySelector<HTMLElement>(".rail-close")?.click();
	}
	queueMicrotask(() => {
		const root = document.querySelector<HTMLElement>(selector);
		if (key === "b" && root?.hidden) {
			document.querySelector<HTMLElement>('[aria-controls="selected-session-tree"]')?.click();
		}
		if (!root || !eligible(root)) {
			return;
		}
		const items =
			key === "t" ? "[data-vim-message]" : key === "s" ? ".session-open, .shelf-toggle" : controls;
		const next = candidates(root, items)[0] ?? candidates(root)[0] ?? root;
		focus(next);
	});
}

function scrollTarget(root: HTMLElement, node: HTMLElement) {
	for (
		let current: HTMLElement | null = node;
		current && root.contains(current);
		current = current.parentElement
	) {
		if (
			current.scrollHeight > current.clientHeight &&
			/^(auto|scroll)$/.test(getComputedStyle(current).overflowY)
		) {
			return current;
		}
	}
	const selector = root.matches(".rail") || node.closest(".rail") ? ".nav-scroll" : "[data-vim-transcript]";
	const fallback = root.querySelector<HTMLElement>(selector);
	return fallback && eligible(fallback) ? fallback : undefined;
}

function motion(root: HTMLElement, node: HTMLElement, key: string) {
	const region =
		node.closest<HTMLElement>("[data-vim-transcript], #selected-session-tree, .rail, .composer-wrap") ?? root;
	const inside = root.contains(region) ? region : root;
	const options = candidates(inside).filter((item) => !item.matches(editing));
	const index = options.indexOf(node);
	const next =
		key === "gg"
			? options[0]
			: key === "G"
				? options.at(-1)
				: index < 0
					? ((key === "j" ? options.find(targetBounds) : options.findLast(targetBounds)) ??
						(key === "j" ? options[0] : options.at(-1)))
					: options[index + (key === "j" ? 1 : -1)];
	if (next) {
		focus(next);
	}
}

/** Install the opt-in controller for the browser tab. */
export function VimNavigation(props: ParentProps) {
	const [enabled, setEnabled] = createSignal(localStorage.getItem(preference) === "on");
	const [hints, setHints] = createSignal<Hints>();
	const [prefix, setPrefix] = createSignal("");
	const [geometry, setGeometry] = createSignal(0);
	const [notice, setNotice] = createSignal<{ text: string; mount: HTMLElement }>();
	const positions = createMemo(() => {
		geometry();
		return hintPositions(hints()?.items ?? []);
	});
	const held = new Set<string>();
	let blocked = false;
	let selectedHint: Selection | undefined;
	let pressedSpace: Selection | undefined;
	let dialog!: HTMLDialogElement;
	let editReturn: HTMLElement | undefined;
	let lastFocus: HTMLElement | undefined;
	let pending = "";
	let timer: ReturnType<typeof setTimeout> | undefined;
	function clear() {
		clearTimeout(timer);
		pending = "";
		setHints(undefined);
		setPrefix("");
	}
	function alert(text: string) {
		const layer = topLayer(active());
		setNotice({ text, mount: layer?.matches("dialog:modal") ? layer : document.body });
	}
	function invalidate() {
		clear();
		blocked = true;
		selectedHint = undefined;
		alert("That hint is no longer available. Press f or F for new hints, or Esc to cancel.");
	}
	function reset() {
		clear();
		blocked = false;
		selectedHint = undefined;
		setNotice(undefined);
	}
	function help() {
		reset();
		dialog.showModal();
	}
	function toggle() {
		setEnabled(!enabled());
		localStorage.setItem(preference, enabled() ? "on" : "off");
		reset();
	}
	function showHints(root: HTMLElement, mode: "fixed" | "visible") {
		const targets = candidates(root).filter(targetBounds);
		const items = mode === "fixed" ? fixedHints(targets) : visibleHints(targets);
		if (items.length) {
			setHints({
				scope: root,
				items,
				mount: root.matches("dialog:modal") ? root : document.body,
				view: viewIdentity(),
			});
		} else {
			alert(
				mode === "fixed"
					? "No fixed hints in view. Press F for all visible controls."
					: "No controls in view.",
			);
		}
	}
	function key(event: KeyboardEvent) {
		const code = event.code || event.key;
		if (event.repeat && held.has(code)) {
			event.preventDefault();
			event.stopPropagation();
			return;
		}
		if (!enabled() || !usableKey(event)) {
			return;
		}
		const k = event.key;
		const activation = k === "Enter" || k === " ";
		const hintMode = k === "f" ? "fixed" : k === "F" ? "visible" : undefined;
		const plain = isPlainVimKey(event);
		if (!plain && !activation) {
			return;
		}
		const node = active();
		const root = scope(node);
		const layer = topLayer(node);
		const consume = () => {
			event.preventDefault();
			event.stopPropagation();
		};
		const shown = hints();
		if (k === " " && !event.repeat) {
			pressedSpace = undefined;
		}
		if (selectedHint && activation) {
			if (!sameSelection(selectedHint, node, root)) {
				invalidate();
			} else if (k === " " && !event.repeat && !node.matches(editing)) {
				pressedSpace = selectedHint;
			}
		}
		if (!event.repeat && k !== "Shift") {
			selectedHint = undefined;
		}
		const sameScope = shown && root === shown.scope && shown.view === viewIdentity();
		if (shown && !sameScope) {
			invalidate();
		}
		const repeatsAction =
			event.repeat &&
			activation &&
			(!node.matches(editing) || (k === "Enter" && node.matches("textarea[data-vim-composer], input")));
		// Modified Enter is not a Vim motion, but the composer still accepts it as activation.
		if (!plain) {
			if (blocked || shown || repeatsAction) {
				consume();
			}
			return;
		}
		if (blocked) {
			if (event.repeat || (!hintMode && k !== "Escape" && k !== "Tab")) {
				consume();
				return;
			}
			reset();
			if (k === "Escape" || hintMode) {
				consume();
				if (hintMode) {
					held.add(code);
					showHints(root, hintMode);
				}
				return;
			}
		}
		if (shown && sameScope) {
			if (k === "Tab") {
				reset();
				return;
			}
			if (k === "Escape" || k === "Enter" || k === " " || k.length === 1) {
				consume();
				if (event.repeat) {
					return;
				}
				held.add(code);
				const label = prefix() + k;
				const exact = shown.items.find((item) => item.label === label);
				if (k === "Escape") {
					reset();
				} else if (exact) {
					if (
						root.contains(exact.target) &&
						eligible(exact.target) &&
						targetBounds(exact.target) &&
						exact.identity === targetIdentity(exact.target)
					) {
						reset();
						focus(exact.target);
						if (active() === exact.target) {
							selectedHint = { item: exact, scope: root, view: shown.view };
						} else {
							invalidate();
						}
					} else {
						invalidate();
					}
				} else if (shown.items.some((item) => item.label.startsWith(label))) {
					setPrefix(label);
				} else {
					invalidate();
				}
			}
			return;
		}
		if (repeatsAction) {
			consume();
			return;
		}
		if (node.matches(editing)) {
			if (k === "Escape" && !node.matches("select")) {
				consume();
				const back = editReturn;
				editReturn = undefined;
				if (back && root.contains(back) && eligible(back) && !back.matches(editing)) {
					focus(back);
				} else if (layer) {
					const control = candidates(layer).find((target) => !target.matches(editing));
					if (control) {
						focus(control);
					}
				} else {
					node.blur();
				}
			}
			return;
		}
		if (node.closest(".context-menu")) {
			if (!event.repeat && hintMode) {
				consume();
				held.add(code);
				showHints(root, hintMode);
			}
			return;
		}
		if (pending) {
			const first = pending;
			clear();
			if (k === "Escape") {
				consume();
				return;
			}
			if (!event.repeat && first === "g" && k === "g") {
				consume();
				motion(root, node, "gg");
				return;
			}
			if (!layer && !event.repeat && first === "g" && ["s", "b", "t", "p"].includes(k)) {
				consume();
				held.add(code);
				jump(k);
				return;
			}
		}
		if (k === "j" || k === "k" || k === "G") {
			consume();
			motion(root, node, k);
			return;
		}
		if (k === "d" || k === "u") {
			const scroller = scrollTarget(root, node);
			if (scroller && root.contains(scroller)) {
				consume();
				scroller.scrollBy(0, scroller.clientHeight * (k === "d" ? 0.5 : -0.5));
				if (scroller.hasAttribute("tabindex") && !targetBounds(node)) {
					scroller.focus({ preventScroll: true });
				}
			}
			return;
		}
		if (event.repeat) {
			return;
		}
		if (k === "g") {
			consume();
			pending = "g";
			setPrefix("g");
			timer = setTimeout(clear, 850);
		} else if (k === "?") {
			if (node.closest("dialog") !== dialog) {
				consume();
				help();
			}
		} else if (hintMode) {
			consume();
			held.add(code);
			showHints(root, hintMode);
		} else if (!layer && (k === "+" || k === "-")) {
			const editor = root.querySelector<HTMLTextAreaElement>("form.composer > textarea[data-vim-composer]");
			if (editor && eligible(editor) && getComputedStyle(editor).resize === "vertical") {
				consume();
				const css = getComputedStyle(editor);
				const step = Number.parseFloat(css.lineHeight) || Number.parseFloat(css.fontSize) * 1.4;
				const height = editor.getBoundingClientRect().height + (k === "+" ? step : -step);
				editor.style.height = `${Math.max(0, height)}px`;
			}
		} else if (k === "i" && !layer) {
			const editor = root.querySelector<HTMLTextAreaElement>("form.composer > textarea[data-vim-composer]");
			if (editor && eligible(editor)) {
				consume();
				held.add(code);
				focus(editor);
			}
		} else if (k === "a" && node.matches("[aria-keyshortcuts='Shift+F10']")) {
			consume();
			node.dispatchEvent(
				new KeyboardEvent("keydown", { key: "F10", shiftKey: true, bubbles: true, cancelable: true }),
			);
		} else if (k === "h" || k === "l") {
			if (node.matches("button[aria-expanded], summary")) {
				const expanded =
					node.tagName === "SUMMARY"
						? node.parentElement?.hasAttribute("open")
						: node.getAttribute("aria-expanded") === "true";
				if (expanded !== (k === "l") && eligible(node)) {
					consume();
					node.click();
				}
			} else if (node.matches("[data-vim-scroll]")) {
				consume();
				node.scrollBy(k === "l" ? 60 : -60, 0);
			}
		}
	}
	function release(event: KeyboardEvent) {
		held.delete(event.code || event.key);
		if (!pressedSpace || (event.code !== "Space" && event.key !== " ")) {
			return;
		}
		const selection = pressedSpace;
		pressedSpace = undefined;
		const node = active();
		// Native buttons click on release, so a valid keydown is not enough.
		if (!sameSelection(selection, node, scope(node))) {
			event.preventDefault();
			event.stopPropagation();
			invalidate();
		}
	}
	const changed = () => {
		if (hints()) {
			invalidate();
		} else {
			clear();
		}
	};
	const blur = () => {
		held.clear();
		changed();
	};
	const scroll = () => {
		if (hints()) {
			setGeometry((revision) => revision + 1);
		}
	};
	onMount(() => {
		const focused = () => {
			const node = active();
			if (node.matches(editing) && !lastFocus?.matches(editing)) {
				editReturn = lastFocus;
			}
			lastFocus = node;
			const shown = hints();
			if (!shown || shown.scope !== scope(node)) {
				changed();
			} else {
				scroll();
			}
		};
		window.addEventListener("keydown", key, true);
		window.addEventListener("keyup", release, true);
		window.addEventListener("focusin", focused);
		window.addEventListener("scroll", scroll, true);
		window.addEventListener("pointerdown", reset, true);
		window.addEventListener("resize", scroll);
		window.addEventListener("blur", blur);
		window.addEventListener("popstate", changed);
		onCleanup(() => {
			window.removeEventListener("keydown", key, true);
			window.removeEventListener("keyup", release, true);
			window.removeEventListener("focusin", focused);
			window.removeEventListener("scroll", scroll, true);
			window.removeEventListener("pointerdown", reset, true);
			window.removeEventListener("resize", scroll);
			window.removeEventListener("blur", blur);
			window.removeEventListener("popstate", changed);
			clearTimeout(timer);
		});
	});
	return (
		<Vim.Provider value={{ enabled, help }}>
			<div class="vim-workspace" data-vim-enabled={enabled() ? "" : undefined}>
				{props.children}
			</div>
			<dialog ref={dialog} class="vim-help" aria-labelledby="vim-help-title">
				<h2 id="vim-help-title">Vim shortcuts</h2>
				<p>Navigate Nest without the mouse. Text fields keep normal editing keys.</p>
				<button type="button" class="secondary" aria-pressed={enabled()} onClick={toggle}>
					Vim navigation: {enabled() ? "On" : "Off"}
				</button>
				<dl>
					<dt>g s / g b / g t</dt>
					<dd>Go to sessions, session tree, or transcript</dd>
					<dt>g p / i</dt>
					<dd>Open project picker or write a message</dd>
					<dt>j / k · gg / G</dt>
					<dd>Next / previous · first / last item</dd>
					<dt>d / u · h / l</dt>
					<dd>Half-page down / up · collapse / expand or scroll sideways</dd>
					<dt>+ / −</dt>
					<dd>Resize the composer where manual resizing is available</dd>
					<dt>f / F</dt>
					<dd>
						Show fixed action labels / number all visible controls. Type a label to focus, then Enter to
						activate.
					</dd>
					<dt>a / Shift+F10</dt>
					<dd>Actions for the focused session, branch, or message</dd>
					<dt>Esc / ?</dt>
					<dd>Leave editing, cancel hints, or dismiss the active layer / show help</dd>
				</dl>
				<form method="dialog">
					<button type="submit" class="secondary">
						Close
					</button>
				</form>
			</dialog>
			<Show when={hints()} keyed>
				{(shown) => (
					<Portal mount={shown.mount}>
						<div class="vim-hints" aria-hidden="true">
							<For each={shown.items}>
								{(hint) => {
									const bounds = () => hint.label.startsWith(prefix()) && positions().get(hint.label);
									return (
										<Show when={bounds()}>
											{(position) => (
												<span
													class="vim-hint"
													style={{ left: `${position().point.left}px`, top: `${position().point.top}px` }}
													data-vim-anchor={`${position().anchor.left},${position().anchor.top}`}
													data-vim-label={hint.label}
												>
													{hint.label}
												</span>
											)}
										</Show>
									);
								}}
							</For>
						</div>
					</Portal>
				)}
			</Show>
			<div role="status" class="sr-only">
				{hints() ? "Control hints active. Type a label to focus a control." : ""}
			</div>
			<Show when={notice()} keyed>
				{(message) => (
					<Portal mount={message.mount}>
						<div role="status" class="context-notice">
							{message.text}
						</div>
					</Portal>
				)}
			</Show>
		</Vim.Provider>
	);
}

export function VimHelpButton() {
	const vim = useVimNavigation();
	return (
		<button
			type="button"
			class="text-button vim-help-button"
			aria-label="Vim shortcuts"
			onClick={vim.help}
			title="Vim shortcuts"
		>
			{vim.enabled() ? "Vim" : "Keys"}
		</button>
	);
}
