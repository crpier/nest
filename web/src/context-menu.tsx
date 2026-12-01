// Share one keyboard-accessible context menu across the sidebar and transcript.
import { createContext, createSignal, For, onCleanup, onMount, Show, useContext } from "solid-js";
import type { ParentProps } from "solid-js";
import { Portal } from "solid-js/web";
import { isPlainVimKey, useVimNavigation } from "./vim-navigation.tsx";

export type MenuAction = { label: string; hint: string; run: () => void };
type TriggerEvent = (MouseEvent | KeyboardEvent) & { currentTarget: HTMLElement };
type OpenMenu = {
	label: string;
	trigger: HTMLElement;
	x: number;
	y: number;
	keyboard: boolean;
	actions: ReadonlyArray<MenuAction>;
};
type Controller = {
	open(event: TriggerEvent, label: string, actions: () => ReadonlyArray<MenuAction>): void;
	close(): void;
	copy(text: string, label: string): void;
};

const MenuContext = createContext<Controller>();

/** Mount a single popup and its clipboard status for the current browser tab. */
export function ContextMenus(props: ParentProps) {
	const [menu, setMenu] = createSignal<OpenMenu>();
	const [notice, setNotice] = createSignal("");
	let timer: ReturnType<typeof setTimeout> | undefined;
	onCleanup(() => clearTimeout(timer));
	function close(restore = false) {
		const trigger = restore ? menu()?.trigger : undefined;
		setMenu(undefined);
		if (trigger?.isConnected) {
			trigger.focus({ preventScroll: true });
		}
	}
	const controller: Controller = {
		open(event, label, actions) {
			const keyboard = "key" in event;
			if (
				event.defaultPrevented ||
				(keyboard && event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10"))
			) {
				return;
			}
			const items = actions();
			if (!items.length) {
				return;
			}
			event.preventDefault();
			event.stopPropagation();
			const trigger = event.currentTarget;
			const anchor = trigger.getBoundingClientRect();
			setMenu({
				label,
				trigger,
				x: keyboard ? anchor.left : event.clientX,
				y: keyboard ? anchor.bottom : event.clientY,
				keyboard,
				actions: items,
			});
		},
		close,
		copy(text, label) {
			void (async () => {
				try {
					await navigator.clipboard.writeText(text);
					setNotice(`${label} copied.`);
				} catch {
					setNotice(`Could not copy ${label.toLowerCase()}.`);
				}
				clearTimeout(timer);
				timer = setTimeout(() => setNotice(""), 2800);
			})();
		},
	};
	return (
		<MenuContext.Provider value={controller}>
			{props.children}
			<Portal>
				<Show when={menu()} keyed>
					{(value) => <Popup {...value} dismiss={close} />}
				</Show>
				<div role="status" classList={{ "context-notice": !!notice(), "sr-only": !notice() }}>
					{notice()}
				</div>
			</Portal>
		</MenuContext.Provider>
	);
}

/** Connect a trigger to the tab's shared context menu. */
export function useContextMenu() {
	const menu = useContext(MenuContext);
	if (!menu) {
		throw new Error("Context menus require a ContextMenus provider");
	}
	return menu;
}

function Popup(props: OpenMenu & { dismiss: (restore?: boolean) => void }) {
	let popup!: HTMLDivElement;
	const vim = useVimNavigation();
	const items = () => [...popup.querySelectorAll<HTMLButtonElement>("button")];
	onMount(() => {
		const margin = 8;
		const box = popup.getBoundingClientRect();
		popup.style.left = `${Math.max(margin, Math.min(props.x, window.innerWidth - box.width - margin))}px`;
		popup.style.top = `${Math.max(margin, Math.min(props.y, window.innerHeight - box.height - margin))}px`;
		items()[0]?.focus({ preventScroll: true });
		const outside = (event: Event) => {
			if (!event.composedPath().includes(popup)) {
				props.dismiss();
			}
		};
		const scrolled = (event: Event) => {
			if (props.keyboard && props.trigger.isConnected) {
				const anchor = props.trigger.getBoundingClientRect();
				// Focus can scroll before the keyboard menu opens and deliver the scroll event afterward.
				if (anchor.left === props.x && anchor.bottom === props.y) {
					return;
				}
			}
			outside(event);
		};
		const dismiss = () => props.dismiss();
		window.addEventListener("pointerdown", outside, true);
		window.addEventListener("scroll", scrolled, true);
		window.addEventListener("resize", dismiss);
		window.addEventListener("popstate", dismiss);
		window.addEventListener("blur", dismiss);
		onCleanup(() => {
			window.removeEventListener("pointerdown", outside, true);
			window.removeEventListener("scroll", scrolled, true);
			window.removeEventListener("resize", dismiss);
			window.removeEventListener("popstate", dismiss);
			window.removeEventListener("blur", dismiss);
		});
	});
	function key(event: KeyboardEvent) {
		if (event.key === "Tab") {
			props.dismiss(true);
			return;
		}
		if (event.key === "Escape") {
			event.preventDefault();
			event.stopPropagation();
			props.dismiss(true);
			return;
		}
		const controls = items();
		const index = controls.findIndex((item) => item.matches(":focus"));
		const next =
			event.key === "Home"
				? 0
				: event.key === "End"
					? controls.length - 1
					: event.key === "ArrowDown" || (vim.enabled() && isPlainVimKey(event) && event.key === "j")
						? (index + 1) % controls.length
						: event.key === "ArrowUp" || (vim.enabled() && isPlainVimKey(event) && event.key === "k")
							? index <= 0
								? controls.length - 1
								: index - 1
							: undefined;
		if (next !== undefined) {
			event.preventDefault();
			controls[next]?.focus();
		}
	}
	return (
		<div ref={popup} class="context-menu" role="menu" aria-label={props.label} onKeyDown={key}>
			<For each={props.actions}>
				{(action) => (
					<button
						type="button"
						role="menuitem"
						data-vim-hint={action.hint}
						tabindex={-1}
						onClick={() => {
							props.dismiss(true);
							if (props.trigger.isConnected) {
								action.run();
							}
						}}
					>
						{action.label}
					</button>
				)}
			</For>
		</div>
	);
}
