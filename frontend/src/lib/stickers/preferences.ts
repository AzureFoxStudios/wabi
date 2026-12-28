import { derived, get, readable, writable } from 'svelte/store';
import { activeServerUrl } from '../serverUrl';
import { enableStickerSound } from './sound';
import { currentUser } from '../presenceIdentity';

// Identical custom emote IDs can mean different pictures on two servers.
export const expressionScope = derived([activeServerUrl, currentUser], ([url, user]) =>
	url && user?.dbUserId && user.dbUserId > 0 ? JSON.stringify([url.replace(/\/+$/, ''), user.dbUserId]) : '');

export interface PlaybackOptions {
	autoplay: boolean;
	sound: boolean;
	reduceMotion: boolean;
}

const defaults: PlaybackOptions = { autoplay: true, sound: false, reduceMotion: false };
const updated = writable<{ scope: string; value: PlaybackOptions } | undefined>();
const storageKey = (scope: string) => 'wabi.stickerPlayback.v1.' + scope;
function readPlayback(scope: string): PlaybackOptions {
	if (!scope || typeof localStorage === 'undefined') return defaults;
	try {
		const value = JSON.parse(localStorage.getItem(storageKey(scope)) ?? '{}');
		return { autoplay: value?.autoplay !== false, sound: value?.sound === true, reduceMotion: value?.reduceMotion === true };
	} catch { return defaults; }
}

export const playback = derived([expressionScope, updated], ([scope, latest]) =>
	scope === latest?.scope ? latest.value : readPlayback(scope));

export function setPlayback(change: Partial<PlaybackOptions>): void {
	const scope = get(expressionScope);
	const value = { ...get(playback), ...change };
	updated.set({ scope, value });
	if (scope) {
		try { localStorage.setItem(storageKey(scope), JSON.stringify(value)); }
		catch { /* A storage-disabled window can still control playback. */ }
	}
}

/** One shared subscription even with many visible messages. Obey Wabi and OS controls together. */
export const reducedMotion = readable(false, set => {
	if (typeof window === 'undefined') return;
	const root = document.documentElement;
	const media = window.matchMedia('(prefers-reduced-motion: reduce)');
	const read = () => set(media.matches || root.dataset.motion === 'reduce' || root.dataset.reduceMotion === 'true');
	const observer = new MutationObserver(read);
	observer.observe(root, { attributes: true, attributeFilter: ['data-motion', 'data-reduce-motion'] });
	media.addEventListener('change', read);
	read();
	return () => { observer.disconnect(); media.removeEventListener('change', read); };
});

export const automaticMotion = derived([playback, reducedMotion], ([options, reduce]) =>
	options.autoplay && !options.reduceMotion && !reduce);

/** After a reload a saved preference still needs a trusted gesture. One
 * subscription across all chat views. Never make a sound to prime the output. */
const automaticSound = derived([automaticMotion, playback], ([auto, options], set) => {
	set(auto && options.sound);
	if (!auto || !options.sound || typeof window === 'undefined') return;
	const controller = new AbortController();
	const enable = (event: Event) => {
		if (!event.isTrusted) return;
		enableStickerSound();
		controller.abort();
	};
	for (const name of ['pointerup', 'keydown']) {
		window.addEventListener(name, enable, { capture: true, signal: controller.signal });
	}
	return () => controller.abort();
}, false);

export function watchStickerSound() {
	return automaticSound.subscribe(() => {});
}
