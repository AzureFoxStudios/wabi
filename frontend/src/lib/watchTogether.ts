/**
 * Watch together after somebody opens it or something is running.
 * First load uses watchPresence.ts.
 */
import { derived, get, writable } from 'svelte/store';
import { getSocket } from '$lib/socketConnection';
import { currentChannel } from '$lib/channelStore';
import { youtubeIdFrom } from './watchId';
import { betterGuess, type ClockGuess } from './watchClock';
import { watchViewOpen } from './watchView';
export { youtubeIdFrom as youtubeIdFromLink };
export {
	watchTogetherKnown,
	watchNotices,
	currentWatchNotice,
	noteWatchInit,
	watchOfferedFor,
	listenWatchNotices,
	type WatchNotice
} from './watchPresence';

export type WatchQueueItem = {
	id: string;
	videoId: string;
	title: string;
	addedBy: string;
	addedByName: string;
};

export type WatchViewer = { userId: string; username: string };

export type WatchVote = { action: string; positionSec?: number | null; yes: number; no: number; needed: number };

export type WatchState = {
	channelId: string;
	videoId?: string | null;
	title: string;
	itemId?: string | null;
	addedBy?: string | null;
	addedByName: string;
	positionSec: number;
	atMs: number;
	playing: boolean;
	serverTimeMs: number;
	control: 'everybody' | 'starter' | 'vote';
	starterUserId?: string | null;
	starterName: string;
	queue: WatchQueueItem[];
	viewers: WatchViewer[];
	vote?: WatchVote | null;
};

export const watchRooms = writable<Record<string, WatchState>>({});
export const watchJoined = writable<Record<string, boolean>>({});
export const watchError = writable<{ channelId: string; code: string } | null>(null);
export const watchReceivedAt = writable<Record<string, number>>({});
export const watchClockGuess = writable<ClockGuess | null>(null);
export const watchPlayerOwner = writable<'stage' | 'panel' | null>(null);

export const currentWatchRoom = derived([watchRooms, currentChannel], ([rooms, channel]) =>
	channel ? rooms[channel] ?? null : null
);

let listening: object | null = null;
let clockTimer: ReturnType<typeof setInterval> | null = null;

function emit(event: string, payload: Record<string, unknown>): void {
	getSocket()?.emit(event, payload);
}

function askClock(): void {
	const socket = getSocket();
	if (!socket) return;
	const sentAt = Date.now();
	socket.timeout(4_000).emit('watch-time', { t0: sentAt }, (error: unknown, answer?: { serverTimeMs?: number }) => {
		if (error || typeof answer?.serverTimeMs !== 'number') return;
		watchClockGuess.update((guess) => betterGuess(guess, sentAt, answer.serverTimeMs!, Date.now()));
	});
}

function startClock(): void {
	askClock();
	askClock();
	askClock();
	if (clockTimer) return;
	clockTimer = setInterval(askClock, 60_000);
}

export function listenWatch(): void {
	const socket = getSocket();
	if (!socket || listening === socket) return;
	listening = socket;
	socket.on('watch-state', (state: WatchState) => {
		if (!state?.channelId) return;
		watchRooms.update((all) => ({ ...all, [state.channelId]: state }));
		watchReceivedAt.update((all) => ({ ...all, [state.channelId]: Date.now() }));
		watchJoined.update((all) => ({ ...all, [state.channelId]: true }));
		watchError.set(null);
	});
	socket.on('watch-error', (payload: { channelId?: string; code?: string; error?: string }) => {
		const channelId = payload?.channelId || get(currentChannel) || '';
		const code = payload?.code || (payload?.error ? 'cannot_write' : 'cannot_write');
		watchError.set({ channelId, code });
	});
	socket.on('watch-left', (payload: { channelId?: string }) => {
		if (!payload?.channelId) return;
		watchJoined.update((all) => ({ ...all, [payload.channelId!]: false }));
	});
	socket.on('watch-gone', (payload: { channelId?: string }) => {
		if (!payload?.channelId) return;
		watchJoined.update((all) => ({ ...all, [payload.channelId!]: false }));
		watchRooms.update((all) => {
			const next = { ...all };
			delete next[payload.channelId!];
			return next;
		});
	});
}

export function afterWatchInit(): void {
	listenWatch();
	const channelId = get(currentChannel);
	if (!channelId) return;
	if (get(watchViewOpen) || get(watchJoined)[channelId]) {
		watchJoined.update((all) => ({ ...all, [channelId]: false }));
		joinWatch(channelId);
	}
}

export function joinWatch(channelId: string): void {
	listenWatch();
	startClock();
	emit('watch-join', { channelId });
}

export function leaveWatch(channelId: string): void {
	emit('watch-leave', { channelId });
	watchJoined.update((all) => ({ ...all, [channelId]: false }));
}

export function addWatch(channelId: string, videoId: string, title: string): void {
	listenWatch();
	emit('watch-add', { channelId, videoId, title: title.slice(0, 200) });
}

export function removeWatch(channelId: string, itemId: string): void {
	emit('watch-remove', { channelId, itemId });
}

export function moveWatch(channelId: string, itemId: string, toIndex: number): void {
	emit('watch-move', { channelId, itemId, to: toIndex });
}

export function playWatch(channelId: string, positionSec?: number): void {
	emit('watch-play', { channelId, positionSec });
}

export function pauseWatch(channelId: string, positionSec?: number): void {
	emit('watch-pause', { channelId, positionSec });
}

export function seekWatch(channelId: string, positionSec: number): void {
	emit('watch-seek', { channelId, positionSec });
}

export function skipWatch(channelId: string): void {
	emit('watch-skip', { channelId });
}

export function endedWatch(channelId: string, itemId: string): void {
	emit('watch-ended', { channelId, itemId });
}

export function modeWatch(channelId: string, mode: 'everybody' | 'starter' | 'vote'): void {
	emit('watch-mode', { channelId, mode });
}

export function voteWatch(channelId: string, yes: boolean): void {
	emit('watch-vote', { channelId, yes });
}

/** Ask YouTube for the title only after the person pressed Watch together. */
export async function titleForWatch(videoId: string): Promise<string> {
	try {
		const target = `https://www.youtube.com/watch?v=${videoId}`;
		const endpoint = `https://www.youtube.com/oembed?url=${encodeURIComponent(target)}&format=json`;
		const res = await fetch(endpoint);
		if (!res.ok) return videoId;
		const data = await res.json();
		const title = typeof data?.title === 'string' ? data.title.trim() : '';
		return title.slice(0, 200) || videoId;
	} catch {
		return videoId;
	}
}

export async function watchTogetherFromLink(channelId: string, url: string): Promise<void> {
	const videoId = youtubeIdFrom(url);
	if (!videoId) return;
	const title = await titleForWatch(videoId);
	joinWatch(channelId);
	for (let i = 0; i < 40 && !get(watchJoined)[channelId]; i++) {
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
	addWatch(channelId, videoId, title);
}

export function watchVolumeKey(): string {
	return 'wabi:watch-volume';
}

export function readWatchVolume(): number {
	try {
		const raw = localStorage.getItem(watchVolumeKey());
		const value = raw == null ? 80 : Number(raw);
		return Number.isFinite(value) ? Math.min(100, Math.max(0, value)) : 80;
	} catch {
		return 80;
	}
}

export function writeWatchVolume(value: number): void {
	try {
		localStorage.setItem(watchVolumeKey(), String(Math.min(100, Math.max(0, Math.round(value)))));
	} catch {
		// Volume lasts for this session only.
	}
}
