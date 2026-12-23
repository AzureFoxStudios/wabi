/** The screen side of reading back: where a room's rows stand, and bringing one of them into view. */
import type { HistoryView } from './messagePagination';

interface HistoryViewOptions {
	container: () => HTMLElement | null | undefined;
	following: () => boolean;
	follow: (latest: boolean) => void;
	gathers?: () => boolean;
}

const HIGHLIGHT_MS = 2000;

/** While one room gives way to the next, the pane that leaves is still there, with the same rows. */
const panesIn = (container: HTMLElement) => container.querySelectorAll<HTMLElement>(':scope > .messages-pane');
function rowsIn(container: HTMLElement): HTMLElement[] {
	const panes = panesIn(container);
	return [...(panes[panes.length - 1] ?? container).querySelectorAll<HTMLElement>('[data-message-id]')];
}
const idOf = (row: HTMLElement) => row.dataset.messageId ?? '';

/** The rows on screen, from the first one that shows, with their distance to the top edge. */
function inView(container: HTMLElement): { id: string; top: number }[] {
	const edge = container.getBoundingClientRect();
	const seen: { id: string; top: number }[] = [];
	for (const row of rowsIn(container)) {
		const box = row.getBoundingClientRect();
		if (box.bottom <= edge.top) continue;
		if (box.top >= edge.bottom) break;
		seen.push({ id: idOf(row), top: box.top - edge.top });
	}
	return seen;
}

export function createHistoryView(options: HistoryViewOptions): HistoryView {
	return {
		place() {
			const container = options.container();
			if (!container || options.following()) return null;
			return inView(container).find((row) => row.id && !row.id.startsWith('optimistic:'))?.id ?? null;
		},
		hold() {
			const container = options.container();
			if (!container || options.following()) return () => {};
			const seen = inView(container);
			// The browser's own anchoring would move the rows a second time.
			container.style.overflowAnchor = 'none';
			return () => {
				const edge = container.getBoundingClientRect().top;
				const now = new Map(rowsIn(container).map((row) => [idOf(row), row]));
				// The first of them that is still there: the one above it may just have been removed.
				const kept = seen.find((row) => now.has(row.id));
				if (kept) {
					const moved = now.get(kept.id)!.getBoundingClientRect().top - edge - kept.top;
					if (moved) container.scrollTop += moved;
				}
				requestAnimationFrame(() => requestAnimationFrame(() => { container.style.overflowAnchor = ''; }));
			};
		},
		stopFollowing() { options.follow(false); },
		show(messageId) {
			const container = options.container();
			if (!container) return false;
			if (messageId === null) {
				options.follow(true);
				container.scrollTop = container.scrollHeight;
				return true;
			}
			const row = rowsIn(container).find((candidate) => idOf(candidate) === messageId);
			if (!row) return false;
			options.follow(false);
			// At once: rows may still be renewed around the reader, which would stop a glide halfway.
			const bring = () => row.scrollIntoView({ block: 'center', behavior: 'auto' });
			bring();
			// The pane of the room before stands above this one until it has faded, and then lets go of its room.
			const settle = (frames: number) => {
				if (panesIn(container).length > 1 && frames > 0) requestAnimationFrame(() => settle(frames - 1));
				else if (row.isConnected) bring();
			};
			if (panesIn(container).length > 1) settle(60);
			row.classList.add('highlighted');
			setTimeout(() => row.classList.remove('highlighted'), HIGHLIGHT_MS);
			// Keyboard and screen reader go on from the message, not from the button that led here.
			row.tabIndex = -1;
			row.focus({ preventScroll: true });
			return true;
		},
		gathers: options.gathers
	};
}
