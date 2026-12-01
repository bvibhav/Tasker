import { createSignal, createEffect, onCleanup, onMount, Show } from "solid-js";
import { handleKeyDown } from "../utils";

/**
 *
 * @param {Object} props
 * @param {string} props.id
 * @param {boolean} props.open
 * @param {number} props.x
 * @param {number} props.y
 * @param {Function} props.onClose
 * @param {Object[]} props.options
 */
export function Menu(props) {
	const [confirmationPromptCb, setConfirmationPromptCb] = createSignal(null);
	let menuRef;
	let confirmBtnRef;

	function close() {
		setConfirmationPromptCb(null);
		props.onClose();
	}

	function handleOptionClick(option, focus) {
		if (option.requiresConfirmation) {
			setConfirmationPromptCb(() => option.onClick);
			if (focus) {
				setTimeout(() => {
					confirmBtnRef.focus();
				}, 0);
			}
			return;
		}
		option.onClick();
		props.onClose();
	}

	function handleOptionConfirmation(e) {
		e.stopImmediatePropagation();
		confirmationPromptCb()();
		setConfirmationPromptCb(null);
		props.onClose();
	}

	onMount(() => {
		const dismiss = event => {
			if (props.open && !menuRef?.contains(event.target)) close();
		};
		document.addEventListener("pointerdown", dismiss);
		onCleanup(() => document.removeEventListener("pointerdown", dismiss));
	});

	createEffect(() => {
		if (!props.open) return;
		const menu = menuRef;
		const x = props.x ?? 0;
		const y = props.y ?? 0;
		queueMicrotask(() => {
			if (!menu?.isConnected) return;
			if (!menu.matches(":popover-open")) menu.showPopover();
			menu.style.left = `${Math.max(0, Math.min(x, window.innerWidth - menu.offsetWidth - 8))}px`;
			menu.style.top = `${Math.max(0, Math.min(y, window.innerHeight - menu.offsetHeight - 8))}px`;
			menu.firstElementChild?.focus();
		});
	});

	return (
		<Show when={props.open}>
			<div
				popover="manual"
				id={props.id}
				ref={(el) => {
					menuRef = el;
				}}
				class="popup"
			>
				<Show
					when={confirmationPromptCb()}
					fallback={props.options.map((option) => (
						<button
							type="button"
							onClick={() => handleOptionClick(option)}
							onKeyDown={(e) =>
								handleKeyDown(
									e,
									() => handleOptionClick(option, true),
									props.onClose,
								)
							}
						>
							{option.label}
						</button>
					))}
				>
					<button
						ref={(el) => {
							confirmBtnRef = el;
						}}
						type="button"
						onClick={handleOptionConfirmation}
						onKeyDown={(e) =>
							handleKeyDown(e, () => handleOptionConfirmation(e), close)
						}
					>
						Confirm
					</button>
					<button
						type="button"
						onClick={close}
						onKeyDown={(e) => handleKeyDown(e, close, close)}
					>
						Cancel
					</button>
				</Show>
			</div>
		</Show>
	);
}
