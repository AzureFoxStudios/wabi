/**
 * Where the rows of a room are held. `channelMessages[room]` is always the latest end of a room:
 * conversation lists and previews read it. A view that can read back has a run of rows of its own,
 * under a key made here, so that two views of one room each keep their place. What happens to a
 * message is told to every run that holds it.
 */
import type { Message } from './socket-types';

const MARK = '\n';
const open = new Map<string, Set<string>>();
let made = 0;

/** A key for the rows of one view of this room. */
export const historyRun = (channelId: string): string => `${channelId}${MARK}${++made}`;
export const roomOf = (key: string): string => key.split(MARK, 1)[0];
export const isRun = (key: string): boolean => key.includes(MARK);

export function openRun(key: string): void {
	const runs = open.get(roomOf(key)) ?? new Set<string>();
	open.set(roomOf(key), runs.add(key));
}
export function closeRun(key: string): void {
	const runs = open.get(roomOf(key));
	runs?.delete(key);
	if (!runs?.size) open.delete(roomOf(key));
}

/** The latest end of the room, and the rows of each view of it. */
export const runsOf = (channelId: string): string[] => [channelId, ...(open.get(channelId) ?? [])];

/** Rooms somebody has open in a view that can read back. */
export const roomsInView = (): string[] => [...open.keys()];

type Rows = Record<string, Message[]>;

/** The rows behind a key. A view that has none of its own yet shows the latest end of its room. */
export const rowsAt = (state: Rows, key: string): Message[] | undefined => state[key] ?? state[roomOf(key)];

/** Change a room's rows wherever they are held. `change` returns the same array when it changes nothing. */
export function inRuns(state: Rows, keys: string[], change: (rows: Message[], key: string) => Message[]): Rows {
	let next = state;
	for (const key of keys) {
		// A view without rows of its own follows the room by itself.
		if (isRun(key) && !state[key]) continue;
		const rows = state[key] ?? [];
		const changed = change(rows, key);
		if (changed === rows) continue;
		if (next === state) next = { ...state };
		next[key] = changed;
	}
	return next;
}

/** One message of a room, from whichever run holds it. */
export function findRow(state: Rows, channelId: string, messageId: string): Message | undefined {
	for (const key of runsOf(channelId)) {
		const row = state[key]?.find((message) => message.id === messageId);
		if (row) return row;
	}
	return undefined;
}

export function withoutRooms(state: Rows, gone: (channelId: string) => boolean): Rows {
	return Object.fromEntries(Object.entries(state).filter(([key]) => !gone(roomOf(key))));
}
