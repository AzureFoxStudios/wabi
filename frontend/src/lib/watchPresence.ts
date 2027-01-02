/**
 * Watch together at the first load: whether this server knows it, which channels are watching
 * something, and where this device watches. The room, the player and the view load later.
 */
import { derived, get, writable } from 'svelte/store';
import { channels, currentChannel } from '$lib/channelStore';

export type WatchNotice = {
	channelId: string;
	running: boolean;
	/** Empty until somebody's browser knew it. */
	title: string;
	name: string;
	userId: string | null;
	viewerCount: number;
};

/** Null until the server has said it. An older one never heard of it, and then nothing of it shows. */
export const watchTogetherKnown = writable<boolean | null>(null);
export const watchNotices = writable<Record<string, WatchNotice>>({});
/** The channel whose video plays on this device. It stays the same while somebody reads elsewhere. */
export const watchingChannel = writable<string | null>(null);

/** Where the player is: in the middle, or in the panel beside the chat. Never in both. */
export type WatchPlace = 'stage' | 'panel';
export const watchPlace = writable<WatchPlace | null>(null);

/** Text and voice channels. A private chat never: the server would learn what people watch there. */
export const watchKind = (channelType: string | null | undefined): boolean => channelType === 'text' || channelType === 'voice';

/** Whether Watch has a place in the channel that is open. */
export const watchOffered = derived([watchTogetherKnown, channels, currentChannel], ([$known, $channels, $channel]) =>
	$known === true && watchKind($channels.find((one) => one.id === $channel)?.type)
);

export function noteWatchInit(payload: { watchTogether?: unknown; watchNotices?: unknown }): void {
	const known = payload.watchTogether === true;
	watchTogetherKnown.set(known);
	watchNotices.set(known && payload.watchNotices && typeof payload.watchNotices === 'object' ? (payload.watchNotices as Record<string, WatchNotice>) : {});
	// The line was gone: the server has forgotten this connection, so it asks to be let in again.
	if (get(watchingChannel)) void import('./watchTogether').then((watch) => watch.comeBack(known));
}

export function noteWatchNotice(notice: WatchNotice): void {
	if (!notice?.channelId) return;
	watchNotices.update(({ [notice.channelId]: _old, ...rest }) => (notice.running ? { ...rest, [notice.channelId]: notice } : rest));
}
