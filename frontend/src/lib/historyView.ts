/** The screen side of reading back: where a room's rows stand, and bringing one of them into view. */
import { get } from 'svelte/store';
import { historyRun } from './historyRuns';
import { channelHasMoreHistory, channelHasNewerHistory, channelHistoryFailed, channelHistoryLoading, loadNewerHistory, loadOlderHistory, registerHistoryView, type HistoryView } from './messagePagination';
import { showNewest } from './messageViewport';

interface HistoryViewOptions {
	/** The view in the center, where links lead. */
	center?: boolean;
	container: () => HTMLElement | null | undefined;
	following: () => boolean;
	follow: (latest: boolean) => void;
	gathers?: () => boolean;
	endSearch?: () => void;
	/** Put away what lies over the messages. */
	reveal?: () => void;
}

const HIGHLIGHT_MS = 2000;

/** While one room gives way to the next, the pane that leaves is still there, before or after the new one; Svelte makes it inert. */
const panesIn = (container: HTMLElement) => container.querySelectorAll<HTMLElement>(':scope > .messages-pane');
const paneOf = (container: HTMLElement) => [...panesIn(container)].find((candidate) => !candidate.inert);
const rowsIn = (container: HTMLElement) => [...(paneOf(container) ?? container).querySelectorAll<HTMLElement>('[data-message-id]')];
const idOf = (row: HTMLElement) => row.dataset.messageId ?? '';
/** Where a message's own words begin: below the name, which only the first of several by one person shows. */
const wordsOf = (row: HTMLElement) =>
	(row.querySelector('.message-body > :not(.message-header, .grouped-deletion-meta)') ?? row).getBoundingClientRect().top;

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

/**
 * Do it now and again in the next two frames: a long message is folded, and a picture gets its
 * size, just after it is drawn. Stops as soon as the reader scrolls.
 */
function overNextFrames(container: HTMLElement, place: () => void, done = () => {}): void {
	place();
	let stood = container.scrollTop;
	let frames = 2;
	const again = () => {
		if (container.scrollTop !== stood || frames-- === 0) { done(); return; }
		place();
		stood = container.scrollTop;
		requestAnimationFrame(again);
	};
	requestAnimationFrame(again);
}

function createHistoryView(options: HistoryViewOptions): HistoryView {
	return {
		center: options.center,
		place() {
			const container = options.container();
			if (!container || options.following()) return null;
			return inView(container).find((row) => row.id && !row.id.startsWith('optimistic:'))?.id ?? null;
		},
		hold() {
			const container = options.container();
			if (!container || options.following()) return () => {};
			const seen = inView(container);
			if (!seen.length) {
				// Between two messages lies more than fits on the screen: the one above it stays where it is.
				const edge = container.getBoundingClientRect().top;
				const above = rowsIn(container).findLast((row) => row.getBoundingClientRect().bottom <= edge);
				if (above) seen.push({ id: idOf(above), top: above.getBoundingClientRect().top - edge });
			}
			// With no message to go by, the room itself stays where it is.
			const room = paneOf(container);
			const topOf = (pane: HTMLElement) => pane.getBoundingClientRect().top - container.getBoundingClientRect().top;
			const stood = room ? topOf(room) : 0;
			const first = rowsIn(container)[0];
			const begins = first && { id: idOf(first), words: wordsOf(first) - container.getBoundingClientRect().top };
			// The browser's own anchoring would move the rows a second time.
			container.style.overflowAnchor = 'none';
			const put = () => {
				const edge = container.getBoundingClientRect().top;
				const rows = rowsIn(container);
				const now = new Map(rows.map((row) => [idOf(row), row]));
				// The first of them that is still there: the one above it may just have been removed.
				// One that begins above the edge may change its height there, unseen, so it comes last.
				const kept = seen.find((row) => row.top >= 0 && now.has(row.id)) ?? seen.find((row) => now.has(row.id));
				if (!kept) {
					if (room?.isConnected) container.scrollTop += topOf(room) - stood;
					return;
				}
				const row = now.get(kept.id)!;
				// The very first row may lose its name when another comes in above it: then its words stay where they are, not its edge.
				const moved = kept.id === begins?.id && rows[0] !== row
					? wordsOf(row) - edge - begins.words
					: row.getBoundingClientRect().top - edge - kept.top;
				if (moved) container.scrollTop += moved;
			};
			return () => overNextFrames(container, put, () => { container.style.overflowAnchor = ''; });
		},
		stopFollowing() { options.follow(false); },
		show(messageId) {
			const container = options.container();
			if (!container) return false;
			if (messageId === null) {
				options.follow(true);
				showNewest(container);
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
				else if (row.isConnected) overNextFrames(container, bring);
			};
			settle(60);
			row.classList.add('highlighted');
			setTimeout(() => row.classList.remove('highlighted'), HIGHLIGHT_MS);
			// Keyboard and screen reader go on from the message, not from the button that led here.
			row.tabIndex = -1;
			row.focus({ preventScroll: true });
			return true;
		},
		gathers: options.gathers,
		endSearch: options.endSearch,
		reveal() {
			const container = options.container();
			if (!options.reveal || !container || container.getClientRects().length) return false;
			options.reveal();
			return true;
		},
		writing() {
			const surface = options.container()?.closest('.chat-container, .dm-conversation, .dm-message-view');
			return Boolean(surface?.contains(document.activeElement));
		}
	};
}

/** Reading back in one view: which rows it shows, and loading on before their end is met. */
export function createHistoryReader(options: HistoryViewOptions) {
	const view = createHistoryView(options);
	let channelId = '';
	let key = '';
	let leave = () => {};
	let lastScrollTop = 0;
	return {
		/** Read this room ('' for none). Returns the key of its rows; empty for none. */
		read(next: string): string {
			if (next === channelId) return key;
			leave();
			channelId = next;
			key = next ? historyRun(next) : '';
			lastScrollTop = 0;
			// The room before this one may have been read far back; this one starts at its end.
			if (next) options.follow(true);
			leave = next ? registerHistoryView(key, view) : () => {};
			return key;
		},
		/** The reader scrolled: load on in the direction they are going. */
		scrolled(target: HTMLElement): void {
			const up = target.scrollTop < lastScrollTop;
			const down = target.scrollTop > lastScrollTop;
			lastScrollTop = target.scrollTop;
			if (!key || get(channelHistoryLoading)[key] || get(channelHistoryFailed)[key]) return;
			const near = Math.max(400, target.clientHeight);
			if (up && target.scrollTop < near && get(channelHasMoreHistory)[key]) loadOlderHistory(key);
			else if (down && target.scrollHeight - target.scrollTop - target.clientHeight < near && get(channelHasNewerHistory)[key]) loadNewerHistory(key);
		},
		/** Something among the rows is about to change its place. Call what this returns when it has. */
		hold: view.hold,
		stop(): void {
			leave();
			leave = () => {};
			channelId = key = '';
		}
	};
}
