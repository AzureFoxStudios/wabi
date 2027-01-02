/**
 * Keeps an open forum, wiki, gallery or board up to date. The server says "something changed in
 * this room" and nothing more; the page then reads again through the ordinary, access-checked API.
 * A look a minute later covers an answer that got lost, and a slow one an event that did.
 */
import { connected, socket } from './socketConnectionState';

export type RoomChangeKind = 'forum' | 'wiki' | 'gallery' | 'tasks' | 'meetings';
export const ROOM_CHANGED = 'room-content-changed';

/** Changes this close together lead to one look. */
const GATHER_MS = 250;
const AGAIN_MS = 60_000;
const FALLBACK_MS = 10 * 60_000;

type RoomSocket = { on: (event: string, fn: (payload?: unknown) => void) => void; off: (event: string, fn: (payload?: unknown) => void) => void };

export interface WatchOptions {
	/** What the server says when something changed. */
	event: string;
	/** Is this one meant for this page? */
	meant?: (payload?: unknown) => boolean;
	/** False while there is nothing on the screen to look for. */
	wanted?: () => boolean;
	/** True while a reload would get in the person's way; the look then waits for `settled()`. */
	busy?: () => boolean;
	/** One quiet reload. `false` means it was set aside and is still due. */
	look: () => Promise<unknown>;
	gatherMs?: number;
	/** How often to look when nothing was heard. Without it only the occasions count. */
	fallbackMs?: number;
}

export interface RoomWatchOptions extends Omit<WatchOptions, 'event' | 'meant' | 'wanted'> {
	kind: RoomChangeKind;
	/** The room on screen now. */
	channelId: () => string | null | undefined;
}

export interface RoomWatch {
	/** Call when `busy` may have ended: a look that waited for it happens now. */
	settled(): void;
	stop(): void;
}

export function watchRoom({ kind, channelId, fallbackMs = FALLBACK_MS, ...rest }: RoomWatchOptions): RoomWatch {
	return watchServer({
		event: ROOM_CHANGED,
		meant: (payload) => {
			const change = payload as { channelId?: unknown; kind?: unknown } | null | undefined;
			return change?.kind === kind && !!change.channelId && change.channelId === channelId();
		},
		wanted: () => !!channelId(),
		fallbackMs,
		...rest
	});
}

/** Looks when the server says so, after the connection was away, and when the app comes back to the front. */
export function watchServer({ event, meant = () => true, wanted = () => true, busy = () => false, look, gatherMs = GATHER_MS, fallbackMs }: WatchOptions): RoomWatch {
	let due = false;
	let running = false;
	let stopped = false;
	let gathering: ReturnType<typeof setTimeout> | null = null;

	const hidden = () => typeof document !== 'undefined' && document.visibilityState === 'hidden';

	function gather() {
		if (stopped || running || gathering !== null) return;
		gathering = setTimeout(() => { gathering = null; void run(); }, gatherMs);
	}
	async function run() {
		if (stopped || running || !due || !wanted() || busy() || hidden()) return;
		due = false;
		running = true;
		try {
			if ((await look()) === false) due = true;
		} catch { /* The page keeps what it shows; the next look tries again. */ }
		running = false;
		if (due) gather();
	}
	function request() {
		due = true;
		gather();
	}

	/** The look may have failed on the way, and not every page can say so: one more a minute later, then the slow ones. */
	let slow: ReturnType<typeof setTimeout> | undefined;
	function lookLater(ms: number) {
		clearTimeout(slow);
		if (!stopped && fallbackMs) slow = setTimeout(() => {
			const waited = due; // for somebody's own work: soon again, in case nobody says that it is done
			request();
			lookLater(waited ? AGAIN_MS : fallbackMs);
		}, Math.min(ms, fallbackMs));
	}
	function occasion() {
		request();
		lookLater(AGAIN_MS);
	}

	const onChange = (payload?: unknown) => { if (meant(payload)) occasion(); };
	let bound: RoomSocket | null = null;
	const stopSocket = socket.subscribe((next: RoomSocket | null) => {
		if (next === bound) return;
		bound?.off(event, onChange);
		bound = next ?? null;
		bound?.on(event, onChange);
	});
	// Whatever happened while the connection was away was not announced to this page.
	let wasConnected: boolean | null = null;
	const stopConnected = connected.subscribe((now) => {
		if (now && wasConnected === false) occasion();
		wasConnected = now;
	});
	const onVisible = () => { if (!hidden()) occasion(); };
	if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisible);
	// Something may have changed between the page's own first read and this moment.
	lookLater(AGAIN_MS);

	return {
		settled() { if (due) gather(); },
		stop() {
			stopped = true;
			if (gathering !== null) clearTimeout(gathering);
			clearTimeout(slow);
			stopSocket();
			stopConnected();
			bound?.off(event, onChange);
			bound = null;
			if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisible);
		}
	};
}
