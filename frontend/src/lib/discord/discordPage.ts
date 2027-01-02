/**
 * The real Discord in the desktop app. Discord's own page stands over the stage in a surface of its own, which the
 * app makes (`src-tauri/src/discord_page.rs`): nothing of ours runs in it and nothing is read from it. This module
 * holds whether it is there, in front or running behind, and what it says about itself.
 */
import { invoke } from '@tauri-apps/api/core';
import { get, writable } from 'svelte/store';
import { isDesktopTauri, isMainWindow } from '$lib/tauri-platform';
import type { Box } from './whatCovers';

export interface DiscordNews {
	running: boolean;
	/** Something of it is on the screen. */
	ready: boolean;
	unread: number;
	dot: boolean;
	/** Chromium is being fetched, once: how much of it is here, in percent. */
	fetching: number | null;
	trouble: 'line' | 'stopped' | null;
}

/** In the page's own pixels; `pageWidth` tells the app how large one is on the window. */
export interface DiscordPlace {
	left: number;
	top: number;
	width: number;
	height: number;
	pageWidth: number;
	cuts: Box[];
	dim: number;
}

const quiet: DiscordNews = { running: false, ready: false, unread: 0, dot: false, fetching: null, trouble: null };

/** This app can show it. A browser and a phone can't, and have no button for it. */
export const discordThere = writable(false);
/** It is in front. */
export const discordOpen = writable(false);
export const discordNews = writable<DiscordNews>(quiet);

/** The shell starts. Discord may be running already, when only the page was loaded again. */
export function startDiscord(): () => void {
	if (!isDesktopTauri() || !isMainWindow()) return () => {};
	let over = false;
	const stops: (() => void)[] = [];
	void (async () => {
		if (!(await invoke<boolean>('discord_there').catch(() => false)) || over) return;
		const { listen } = await import('@tauri-apps/api/event');
		for (const each of [
			listen<DiscordNews>('discord-news', ({ payload }) => discordNews.set(payload)),
			listen('discord-wanted', openDiscord),
			listen('discord-pressed', pressedOutside)
		]) {
			const stop = await each;
			if (over) stop();
			else stops.push(stop);
		}
		if (over) return;
		discordNews.set(await invoke<DiscordNews>('discord_news'));
		discordThere.set(true);
	})().catch((error) => console.warn('[discord] the app did not answer', error));
	return () => {
		over = true;
		for (const stop of stops) stop();
		leaveDiscord();
	};
}

export function openDiscord(): void {
	discordOpen.set(true);
}

/** Back to Wabi. Discord goes on behind, so its number and its notifications stay right. */
export function leaveDiscord(): void {
	if (!get(discordOpen)) return;
	discordOpen.set(false);
	hideDiscord();
}

/** Its stage is gone, whatever took it away: the surface must never stay behind alone. */
export function hideDiscord(): void {
	void invoke('discord_hide').catch(() => {});
}

/** Away with it and with the memory it takes. The sign-in stays. */
export function endDiscord(): void {
	discordOpen.set(false);
	discordNews.set(quiet);
	void invoke('discord_close').catch(() => {});
}

export const showDiscord = (place: DiscordPlace) => invoke<DiscordNews>('discord_open', { place }).then((news) => discordNews.set(news));
export const placeDiscord = (place: DiscordPlace) => invoke<void>('discord_place', { place });

/** Once more after trouble. A page that stopped starts over, signed in as before. */
export const tryDiscordAgain = () => invoke<void>('discord_again');

/** A press into Discord's surface is a press beside whatever Wabi has open. The page itself never sees it. */
function pressedOutside(): void {
	const at = document.querySelector('.discord-stage') ?? document.body;
	for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) at.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true }));
}
