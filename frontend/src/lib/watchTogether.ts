/**
 * The room this device watches in: what the server says about it, and what people press. It loads
 * when somebody opens Watch or is let back in; what the first load needs is in watchPresence.ts.
 */
import { get, writable } from 'svelte/store';
import { getSocket } from '$lib/socketConnection';
import { currentChannel } from '$lib/channelStore';
import { currentUser } from '$lib/presenceIdentity';
import { dockCanPin, floatPanel, liftPanel, openRightPanel } from '$lib/layoutStoreRightPanel';
import { activeWorkspaceView, selectWorkspaceView } from '$lib/workspaceNavigationState';
import { afterPress, betterGuess, controls, positionAt, type ClockGuess, type WatchAction, type WatchControl, type WatchItem, type WatchRoom } from './watchClock';
import type { RoomNow } from './watchSteer';
import { watchingChannel, watchPlace, type WatchPlace } from './watchPresence';

/** Null until the server let this device in. */
export const watchRoom = writable<WatchRoom | null>(null);
/** What went wrong, as a short code (`watch.err_…`). It goes away by itself. */
export const watchSaid = writable<{ channelId: string; code: string } | null>(null);

const ASK_CLOCK_MS = 60_000;
const ANSWER_MS = 10_000;
const SAID_MS = 7_000;
/** A panel that is moved is gone for a moment. Only somebody who stays away has left. */
const GONE_MS = 1_500;

let receivedAt = 0;
let guess: ClockGuess | null = null;
let clockTimer: ReturnType<typeof setInterval> | undefined;
let saidTimer: ReturnType<typeof setTimeout> | undefined;
let listening: object | null = null;
/** What the server said last, without what was pressed here since. */
let confirmed: WatchRoom | null = null;
/** Whoever joined. Another account on this page doesn't come back in by itself. */
let joinedAs = '';
let waiting: ((joined: boolean) => void)[] = [];
const views = new Set<WatchPlace>();

export const me = (): string => {
	const user = get(currentUser);
	return typeof user?.dbUserId === 'number' ? `user-${user.dbUserId}` : (user?.id ?? '');
};

/** The second everybody is at, and whether it plays. */
export function roomNow(): RoomNow {
	const room = get(watchRoom);
	return room ? { at: positionAt(room, Date.now(), receivedAt, guess), playing: room.playing } : { at: 0, playing: false };
}

/** Nothing is kept for later: what somebody pressed without a line is old news when it is back. */
function emit(event: string, more: Record<string, unknown> = {}): boolean {
	const channelId = get(watchingChannel);
	const socket = getSocket();
	if (!channelId || !socket?.connected) return false;
	socket.emit(event, { channelId, ...more });
	return true;
}
/** The same for a press: whoever pressed hears that it didn't go out. */
function ask(event: string, more: Record<string, unknown> = {}): boolean {
	const sent = emit(event, more);
	const channelId = get(watchingChannel);
	if (!sent && channelId) say(channelId, 'no_answer');
	return sent;
}

export function say(channelId: string, code: string): void {
	clearTimeout(saidTimer);
	watchSaid.set({ channelId, code });
	saidTimer = setTimeout(() => watchSaid.set(null), SAID_MS);
}

function answered(joined: boolean): void {
	for (const tell of waiting.splice(0)) tell(joined);
}

/** This device doesn't watch any more, whoever decided it. */
function forget(): void {
	clearInterval(clockTimer);
	clockTimer = undefined;
	watchingChannel.set(null);
	watchRoom.set((confirmed = null));
	answered(false);
}

function askClock(): void {
	const sentAt = Date.now();
	getSocket()?.timeout(5_000).emit('watch-time', { t0: sentAt }, (error: unknown, answer?: { serverTimeMs?: number }) => {
		if (error || typeof answer?.serverTimeMs !== 'number') return;
		guess = betterGuess(guess, sentAt, answer.serverTimeMs, Date.now());
	});
}

function startClock(): void {
	clearInterval(clockTimer);
	clockTimer = setInterval(askClock, ASK_CLOCK_MS);
	for (let i = 0; i < 3; i++) askClock();
}

/** No longer let in: the room is closed to this person, not only one button. */
const SHUT = new Set(['no_access', 'private', 'wrong_kind', 'timed_out']);

function listen(): void {
	const socket = getSocket();
	if (!socket || listening === socket) return;
	listening = socket;
	socket.on('watch-state', (room: WatchRoom) => {
		if (!room?.channelId || room.channelId !== get(watchingChannel)) return;
		if (confirmed && room.rev < confirmed.rev) return;
		receivedAt = Date.now();
		watchRoom.set((confirmed = room));
		answered(true);
		findTitles(room);
	});
	socket.on('watch-error', ({ channelId, code }: { channelId: string; code: string }) => {
		const here = channelId === get(watchingChannel);
		// Pressed while the line was coming back; it is being let in right now.
		if (here && code === 'join_first') return;
		say(channelId, code);
		if (here && SHUT.has(code)) forget();
		// It was shown already as if it had gone through.
		else if (here) watchRoom.set(confirmed);
	});
	socket.on('watch-gone', ({ channelId }: { channelId: string }) => {
		if (channelId !== get(watchingChannel)) return;
		forget();
		say(channelId, 'gone');
	});
}

/** The line was away and is back: in again, if it is still the same person and a server that knows it. */
export function comeBack(known: boolean): void {
	if (!known || joinedAs !== me()) return forget();
	listen();
	startClock();
	emit('watch-join');
}

/** True once the server let us in. One video at a time: joining here leaves the other channel's. */
export function joinWatch(channelId: string): Promise<boolean> {
	listen();
	if (get(watchingChannel) === channelId && get(watchRoom)) return Promise.resolve(true);
	if (get(watchingChannel) !== channelId) {
		leaveWatch();
		watchingChannel.set(channelId);
		joinedAs = me();
		startClock();
		emit('watch-join');
		setTimeout(() => {
			if (get(watchingChannel) !== channelId || get(watchRoom)) return;
			leaveWatch();
			say(channelId, 'no_answer');
		}, ANSWER_MS);
	}
	return new Promise((resolve) => waiting.push(resolve));
}

export function leaveWatch(): void {
	emit('watch-leave');
	forget();
}

/**
 * Each view says that it is there. The player belongs to one of them; when that one closes, the
 * other takes it over, and when none is left this person has left.
 */
export function viewOpened(place: WatchPlace): () => void {
	views.add(place);
	const owner = get(watchPlace);
	if (!owner || !views.has(owner)) watchPlace.set(place);
	return () => {
		views.delete(place);
		setTimeout(() => {
			const now = get(watchPlace);
			if (now && views.has(now)) return;
			const [other] = views;
			watchPlace.set(other ?? null);
			if (!other && get(watchingChannel)) leaveWatch();
		}, GONE_MS);
	};
}

/** Beside the chat. Where there is no room for a panel, it becomes a small window over the page. */
export function besideChat(): void {
	watchPlace.set('panel');
	if (get(dockCanPin)) openRightPanel('watch');
	else floatPanel('watch');
	if (get(activeWorkspaceView) === 'watch') selectWorkspaceView('messages');
}

/** In the middle. The panel goes: there is one player. */
export function onStage(): void {
	watchPlace.set('stage');
	liftPanel('watch');
	const channelId = get(watchingChannel);
	if (!channelId || channelId === get(currentChannel)) return selectWorkspaceView('watch');
	// Going to another channel closes what is open in the middle, so Watch opens after that.
	const stop = currentChannel.subscribe((now) => {
		if (now !== channelId) return;
		setTimeout(() => {
			stop();
			selectWorkspaceView('watch');
		});
	});
	window.dispatchEvent(new CustomEvent('wabi:navigate', { detail: { view: 'chat', channelId, preserveRightPanel: true } }));
}

/** From the chat: join, with this video if there is one, and show it where it already is. */
export async function openWatch(channelId: string, videoId?: string): Promise<void> {
	const joined = joinWatch(channelId);
	if (views.has('panel')) watchPlace.set('panel');
	else if (channelId === get(currentChannel)) selectWorkspaceView('watch');
	else besideChat();
	if ((await joined) && videoId) addWatch(videoId);
}

export function addWatch(videoId: string): void {
	ask('watch-add', { videoId, title: '' });
}
export function removeWatch(itemId: string): void {
	ask('watch-remove', { itemId });
}
export function moveWatch(itemId: string, to: number): void {
	ask('watch-move', { itemId, to });
}
export function endedWatch(itemId: string): void {
	emit('watch-ended', { itemId });
}
export function voteWatch(vote: number, yes: boolean): void {
	ask('watch-vote', { vote, yes });
}

export function pressWatch(action: WatchAction, more: { positionSec?: number; mode?: WatchControl } = {}): void {
	const room = get(watchRoom);
	if (!room || !ask('watch-press', { action, ...more })) return;
	if (controls(room, me())) {
		const serverNow = guess ? Date.now() + guess.offsetMs : room.serverTimeMs + (Date.now() - receivedAt);
		watchRoom.set(afterPress(room, action, more.positionSec ?? roomNow().at, serverNow));
	}
}

/** What YouTube calls it. Asked by the browser of whoever added it, once, and only after they did. */
const titles = new Map<string, Promise<string>>();
function askTitle(videoId: string): Promise<string> {
	const known = titles.get(videoId);
	if (known) return known;
	const page = encodeURIComponent(`https://www.youtube.com/watch?v=${videoId}`);
	const asked = fetch(`https://www.youtube.com/oembed?format=json&url=${page}`, { credentials: 'omit', signal: AbortSignal.timeout(8_000) })
		.then((answer) => (answer.ok ? answer.json() : null))
		.then((found: { title?: unknown } | null) => (typeof found?.title === 'string' ? found.title.trim().slice(0, 200) : ''))
		.catch(() => '');
	titles.set(videoId, asked);
	return asked;
}

/** The title of an entry of one's own. The player knows it too, as soon as it has loaded. */
export function nameWatch(item: Pick<WatchItem, 'id'>, title: string): void {
	const room = get(watchRoom);
	const entry = [room?.current, ...(room?.queue ?? [])].find((one) => one?.id === item.id);
	if (title && entry && !entry.title && entry.addedBy === me()) emit('watch-title', { itemId: entry.id, title: title.slice(0, 200) });
}

function findTitles(room: WatchRoom): void {
	for (const item of [room.current, ...room.queue]) {
		if (item && !item.title && item.addedBy === me()) void askTitle(item.videoId).then((title) => nameWatch(item, title));
	}
}

const VOLUME = 'wabi:watch-volume';
export function readWatchVolume(): number {
	try {
		const kept = Number(localStorage.getItem(VOLUME) ?? 80);
		return kept >= 0 && kept <= 100 ? Math.round(kept) : 80;
	} catch {
		return 80;
	}
}
export function keepWatchVolume(volume: number): void {
	try {
		localStorage.setItem(VOLUME, String(Math.round(volume)));
	} catch {
		// It lasts until the page closes.
	}
}
