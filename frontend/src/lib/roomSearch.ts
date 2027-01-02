/**
 * The search field of a room. The server looks through the whole room and sends what fits, the newest first
 * (messagePagination.ts, `openSearch`). Two kinds of rooms are read back on this device instead, page by page until
 * there is a page of results: those of a server from before it could search, and private chats, because what somebody
 * looks for in one is nobody else's business.
 */
import { tick } from 'svelte';
import { derived, get, writable, type Readable } from 'svelte/store';
import { parseSearchQuery } from './components/chat/searchFilter';
import { HISTORY_PAGE } from './historyWindow';
import {
	channelHasMoreHistory, channelHasNewerHistory, channelHistoryFailed, channelHistoryLoading,
	closeSearch, loadLatestHistory, loadOlderHistory, openSearch, retryHistory, searchRoom, serverSearches
} from './messagePagination';

/** After the last letter: not every one of them is a question. */
const PAUSE_MS = 250;
/** Pages this device reads back by itself for one search. */
const MOST_PAGES = 80;

export interface SearchProgress {
	looking: boolean;
	failed: boolean;
	/** The room goes on below the results. */
	more: boolean;
}
export const NO_SEARCH: SearchProgress = { looking: false, failed: false, more: false };

interface RoomSearch extends Readable<SearchProgress & {
	/** Whose rows the results are among. Empty while the rows that are there anyway have to do. */
	key: string;
}> {
	/** Look for this. Without a room or a question the search ends. `here`: nobody but this device looks. */
	look(room: string, query: string, here: boolean): void;
	again(): void;
	stop(): void;
}

const loaded = (key: string) => new Promise<void>((done) => {
	let over = false, stop = () => {};
	stop = channelHistoryLoading.subscribe((loading) => { if (!loading[key]) { over = true; stop(); done(); } });
	if (over) stop();
});

/** `view`: the key of the rows on screen. `results`: how many of those shown fit. */
export function createRoomSearch(view: () => string, results: () => number, pauseMs = PAUSE_MS): RoomSearch {
	let asked = { room: '', query: '', here: false }, key = '', turn = 0;
	let pause: ReturnType<typeof setTimeout> | undefined;
	const waits = writable(false), opened = writable('');

	const state = derived([opened, waits, channelHasMoreHistory, channelHistoryLoading, channelHistoryFailed], ([key, waiting, more, loading, failed]) => ({
		key: more[key] === undefined ? '' : key,
		looking: waiting || Boolean(loading[key]),
		failed: !waiting && failed[key] === 'latest',
		more: Boolean(more[key])
	}));

	function end(): void {
		if (key) closeSearch(key);
		opened.set(key = '');
	}

	/** Page by page, until there is a page of results or the room begins. */
	async function readBack(): Promise<void> {
		const at = view(), now = turn;
		waits.set(true);
		if (get(channelHasNewerHistory)[at]) loadLatestHistory(at);
		for (let page = 0; page < MOST_PAGES; page += 1) {
			await loaded(at);
			await tick();
			if (now !== turn) return;
			if (results() >= HISTORY_PAGE || !get(channelHasMoreHistory)[at] || get(channelHistoryFailed)[at]) break;
			loadOlderHistory(at);
		}
		waits.set(false);
	}

	function begin(): void {
		if (asked.here || !get(serverSearches)) { end(); void readBack(); return; }
		const { text, byUser, hasTypes } = parseSearchQuery(asked.query);
		const find = { text, ...(byUser && { by: byUser }), ...(hasTypes.length && { has: hasTypes }) };
		if (key) searchRoom(key, find);
		else opened.set(key = openSearch(asked.room, find));
		waits.set(false);
	}

	const unfollow = serverSearches.subscribe((can) => { if (!can && key) begin(); });

	return {
		subscribe: state.subscribe,
		look(room, query, here) {
			const before = asked;
			if (room === before.room && query === before.query && here === before.here) return;
			clearTimeout(pause);
			turn += 1;
			// More letters narrow what was found. Any other words begin anew.
			if (room !== before.room || here !== before.here || !before.query || !query.startsWith(before.query)) end();
			asked = { room, query, here };
			waits.set(Boolean(room && query));
			if (room && query) pause = setTimeout(begin, pauseMs);
			else end();
		},
		again: () => retryHistory(key),
		stop() {
			clearTimeout(pause);
			turn += 1;
			unfollow();
			end();
		}
	};
}
