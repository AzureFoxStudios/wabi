/**
 * First-load Watch: whether the server knows it, and which channels are running
 * something. The view, player, queue and most words load later.
 */
import { derived, get, writable } from 'svelte/store';
import { getSocket } from '$lib/socketConnection';
import { currentChannel } from '$lib/channelStore';

export type WatchNotice = {
	channelId: string;
	title: string;
	videoId?: string | null;
	startedBy: string;
	startedById?: string | null;
	viewerCount: number;
	playing: boolean;
	running: boolean;
};

export const watchTogetherKnown = writable(false);
export const watchNotices = writable<Record<string, WatchNotice>>({});
export const currentWatchNotice = derived([watchNotices, currentChannel], ([notices, channel]) =>
	channel ? notices[channel] ?? null : null
);

let listening: object | null = null;

export function noteWatchInit(payload: { watchTogether?: unknown; watchNotices?: unknown }): void {
	watchTogetherKnown.set(payload?.watchTogether === true);
	if (payload?.watchNotices && typeof payload.watchNotices === 'object') {
		watchNotices.set(payload.watchNotices as Record<string, WatchNotice>);
	} else if (payload?.watchTogether !== true) {
		watchNotices.set({});
	}
	void import('./watchTogether').then((watch) => watch.afterWatchInit());
}

export function watchOfferedFor(channelType: string | null | undefined): boolean {
	if (!get(watchTogetherKnown)) return false;
	return channelType === 'text' || channelType === 'voice';
}

export function listenWatchNotices(): void {
	const socket = getSocket();
	if (!socket || listening === socket) return;
	listening = socket;
	socket.on('watch-notice', (notice: WatchNotice) => {
		if (!notice?.channelId) return;
		watchNotices.update((all) => {
			const next = { ...all };
			if (notice.running) next[notice.channelId] = notice;
			else delete next[notice.channelId];
			return next;
		});
	});
}
