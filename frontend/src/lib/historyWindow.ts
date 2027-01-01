/**
 * The part of a room's history that is held in memory and on screen: a run of messages without a
 * hole, never the whole room. Pure functions, so the rules can be tested without a server.
 */
import type { Message } from './socket-types';

/** Messages asked for in one step of reading back or on: drawing them must not be felt while scrolling. */
export const HISTORY_PAGE = 30;
/** Messages a room opens with, at its end or around one message: more than a tall screen shows. */
export const OPENING_PAGE = 50;
/** Rows kept while somebody reads far back. What falls off is loaded again when it is needed. */
export const WINDOW_ROWS = 300;
/** New messages may take the window this far past WINDOW_ROWS before it is cut again. */
export const WINDOW_SLACK = 100;

/** Rows kept while the reader follows the latest message: each new one redraws them all, so few. */
export const FOLLOWING_ROWS = 100;
/** New messages may take those this far before they are cut again. */
export const FOLLOWING_SLACK = 50;

/** Rows only this device has, being sent or refused, or made here (directions): they stay whatever part of the history is shown. */
export const isLocalRow = (message: Message): boolean => Boolean(message.localCard) || (Boolean(message.deliveryState) && String(message.id).startsWith('optimistic:'));

/** A message the server holds, so that a page can be read on from it. */
export function isStoredRow(message: Message): boolean {
	return Boolean(message.id) && !String(message.id).startsWith('optimistic:') && !message.localCard;
}

/** The latest message of the room itself: what was not sent yet stands behind it. */
export const latestStored = (rows: Message[] = []): Message | undefined => rows.findLast(isStoredRow);

/** What a list of rooms says about one: its latest message, or what is just being sent there. One that was refused stands in its room and is no news. */
export const latestNews = (rows: readonly Message[] = []): Message | undefined => rows.findLast((row) => !row.localCard && row.deliveryState !== 'failed');

/** Written here and not in the room yet: on its way, waiting, or refused. */
const isUnsent = (message: Message): boolean => isLocalRow(message) && !message.localCard;

/** What was not sent stands at the end, whatever comes in, until it is in the room or taken away: nobody has to look for it. */
export function unsentLast(rows: Message[]): Message[] {
	const first = rows.findIndex(isUnsent);
	if (first < 0 || rows.slice(first).every(isUnsent)) return rows;
	return [...rows.filter((row) => !isUnsent(row)), ...rows.filter(isUnsent)];
}

/**
 * A message the server has named stands where its time says, as it will when the room is loaded again: in front of the
 * latest ones that are later. One that was sent a second time was in the room already, and others have come since.
 */
export function byItsTime(rows: Message[], id: string): Message[] {
	const at = rows.findIndex((row) => row.id === id);
	const time = Number(rows[at]?.timestamp);
	let to = at;
	for (let i = at - 1; i >= 0; i--) {
		if (!isStoredRow(rows[i])) continue;
		if (!(Number(rows[i].timestamp) > time)) break;
		to = i;
	}
	return to === at ? rows : [...rows.slice(0, to), rows[at], ...rows.slice(to, at), ...rows.slice(at + 1)];
}

/**
 * Keep `max` stored rows from one end. `cut` says whether rows fell off the other end.
 * Rows of one moment stay together: a cursor between two of them could lose or repeat one.
 */
export function cutWindow(rows: Message[], keep: 'oldest' | 'newest', max = WINDOW_ROWS): { rows: Message[]; cut: boolean } {
	const stored = rows.filter((row) => !isLocalRow(row));
	if (stored.length <= max) return { rows, cut: false };
	let at = keep === 'oldest' ? max : stored.length - max;
	const together = (index: number) => index > 0 && index < stored.length && stored[index - 1].timestamp === stored[index].timestamp;
	while (together(at)) at += keep === 'oldest' ? 1 : -1;
	const kept = keep === 'oldest' ? stored.slice(0, at) : stored.slice(at);
	if (kept.length === stored.length) return { rows, cut: false };
	return { rows: [...kept, ...rows.filter(isLocalRow)], cut: true };
}

/**
 * A page of the server among the rows held, by time. Within one millisecond the page has the
 * server's order, so it stays as it is: at the place of the rows it shares with those held
 * (`shared`, their indexes), else in front of them when it is from further back, else behind them.
 */
export function placePage(held: Message[], shared: Set<number>, page: Message[], older: boolean): Message[] {
	const time = (row: Message) => Number(row.timestamp) || 0;
	const at = shared.size ? Math.min(...shared) : older ? 0 : held.length;
	return [...held.slice(0, at), ...page, ...held.slice(at).filter((_, index) => !shared.has(at + index))]
		.sort((left, right) => time(left) - time(right));
}

/** A page that takes the place of what was shown, with the rows only this device has behind it. */
export function replaceWindow(rows: Message[], page: Message[]): Message[] {
	const ids = new Set(page.map((row) => row.id));
	const clientIds = new Set(page.map((row) => row.clientMessageId).filter(Boolean));
	return [...page, ...rows.filter((row) => isLocalRow(row) && !ids.has(row.id) && !(row.clientMessageId && clientIds.has(row.clientMessageId)))];
}
