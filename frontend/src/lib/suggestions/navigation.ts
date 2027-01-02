import type { Emoji } from '$lib/socket-types';

export interface SuggestionRow {
	key: string;
	label: string;
	detail?: string;
	hint?: string;
	character?: string;
	emoji?: Emoji;
	/** Whose it is: shown with its picture, or its first letter. */
	bot?: { name: string; picture: string | null };
}
export type SuggestionKind = 'mention' | 'emoji' | 'command' | 'search' | 'value';
export type SuggestionAction = { move: number } | 'accept' | 'close' | null;

/** Keep editing shortcuts, IME candidate selection, Shift+Tab and modified Enter with the host. */
export function suggestionKey(event: KeyboardEvent, count: number, active: number, tab = true): SuggestionAction {
	if (event.defaultPrevented || event.isComposing || event.keyCode === 229 ||
		event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return null;
	if (event.key === 'Escape') return 'close';
	if (!count) return null;
	switch (event.key) {
		case 'ArrowDown': return { move: (active + 1) % count };
		case 'ArrowUp': return { move: active <= 0 ? count - 1 : active - 1 };
		case 'PageDown': return { move: Math.min(count - 1, active + 6) };
		case 'PageUp': return { move: Math.max(0, active - 6) };
		case 'Tab': return tab && active >= 0 ? 'accept' : null;
		case 'Enter': return active >= 0 ? 'accept' : null;
		default: return null;
	}
}

export function consumeKey(event: KeyboardEvent) {
	event.preventDefault();
	event.stopPropagation();
}

/** Scroll only the list. scrollIntoView can move a message or editor behind a popup. */
export function revealOption(list: HTMLElement, item: HTMLElement) {
	const viewport = list.getBoundingClientRect();
	const row = item.getBoundingClientRect();
	if (row.top < viewport.top) list.scrollTop += row.top - viewport.top - 4;
	else if (row.bottom > viewport.bottom) list.scrollTop += row.bottom - viewport.bottom + 4;
}

export function popupPlacement(
	anchor: Pick<DOMRect, 'left' | 'top' | 'bottom' | 'width'>,
	viewport: { left: number; top: number; width: number; height: number }
) {
	const margin = 8;
	const width = Math.max(0, Math.min(440, Math.max(280, anchor.width), viewport.width - 2 * margin));
	const left = Math.max(viewport.left + margin, Math.min(anchor.left, viewport.left + viewport.width - width - margin));
	const above = anchor.top - viewport.top;
	const below = viewport.top + viewport.height - anchor.bottom;
	const down = below > above;
	const height = Math.max(44, Math.min(320, (down ? below : above) - 2 * margin, viewport.height - 2 * margin));
	const edge = down ? Math.max(viewport.top + margin, anchor.bottom + margin)
		: Math.min(viewport.top + viewport.height - margin, anchor.top - margin);
	return { down, edge, left, width, height };
}
