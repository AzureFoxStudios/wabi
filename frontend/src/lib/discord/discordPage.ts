/**
 * The real Discord in the desktop app. Discord's own page stands over the stage in a surface of its own, which the
 * app makes (`src-tauri/src/discord_page.rs`): nothing of ours runs in it and nothing is read from it. This module
 * holds whether it is there, in front or running behind, and what it says about itself.
 */
import { invoke } from '@tauri-apps/api/core';
import { get, writable } from 'svelte/store';
import { _ } from '$lib/i18n';
import { toast } from '$lib/toast';
import { isDesktopTauri, isMainWindow } from '$lib/tauri-platform';
import type { Box } from './whatCovers';

export type DiscordDevice = 'audio' | 'video';

export interface DiscordNews {
	running: boolean;
	/** Something of it is on the screen. */
	ready: boolean;
	unread: number;
	dot: boolean;
	/** Chromium is being fetched, once: how much of it is here, in percent. */
	fetching: number | null;
	/** The person lets it use the microphone or the camera. */
	allowed: boolean;
	/** On Windows: what it waits for, and the person hasn't answered yet. On Linux Chromium's helper asks by itself. */
	asks: DiscordDevice | null;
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
	/** Wabi's ground there. The app paints its window with it, so no line of the desktop's color stands at an edge. */
	ground: string;
}

const quiet: DiscordNews = { running: false, ready: false, unread: 0, dot: false, fetching: null, allowed: false, asks: null, trouble: null };

/**
 * What shows it. `system` is the desktop's own web engine, the weaker one; two answers say why it is that one: on
 * Wayland Chromium needs Wabi to start once more, and some systems forbid Chromium to lock its pages in.
 */
export type DiscordEngine = 'chromium' | 'chromium-through-x11' | 'chromium-after-restart' | 'forbidden' | 'system';
export const discordEngine = writable<DiscordEngine>('system');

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
			listen<{ name: string; whole: boolean }>('discord-file', ({ payload }) => toast(get(_)(payload.whole ? 'discord_page.file_here' : 'discord_page.file_broken', { values: { name: payload.name } }), payload.whole ? {} : { tone: 'error' })),
			listen('discord-pressed', pressedOutside)
		]) {
			const stop = await each;
			if (over) stop();
			else stops.push(stop);
		}
		if (over) return;
		discordNews.set(await invoke<DiscordNews>('discord_news'));
		discordEngine.set(await invoke<DiscordEngine>('discord_engine'));
		const waited = await invoke<boolean>('discord_was_waited_for');
		if (over) return;
		discordThere.set(true);
		if (waited) openByItself();
	})().catch((error) => console.warn('[discord] the app did not answer', error));
	return () => {
		over = true;
		for (const stop of stops) stop();
		leaveDiscord();
	};
}

/** It opened at the start, after Wabi started again for it, and nobody has pressed anything in Wabi since. */
export const discordByItself = writable(false);
function openByItself(): void {
	const pressed = (event: Event) => {
		if (!event.isTrusted) return;
		for (const type of ['pointerdown', 'keydown']) window.removeEventListener(type, pressed, true);
		discordByItself.set(false);
	};
	for (const type of ['pointerdown', 'keydown']) window.addEventListener(type, pressed, true);
	discordByItself.set(true);
	openDiscord();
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

/** No microphone and no camera any more. Discord loads again for it, and that ends a call. The next one asks. */
export const takeBackFromDiscord = () => void invoke<void>('discord_take_back').catch(() => {});

/** "Not now" holds for a moment, and the next time Discord asks again. */
export const answerDiscord = (device: DiscordDevice, allow: boolean) => void invoke<void>('discord_answer', { device, allow }).catch(() => {});

/** On Wayland: Wabi starts once more, with its window through X11, where Chromium can stand in it, or without again. */
export const startAgainForDiscord = (throughX11: boolean) => invoke<void>('discord_start_again', { throughX11 });

const TOLD = 'wabi.discord.engine';
/** Whether the person has read why it is the weaker engine here. Asked once for each reason. */
export const toldAboutEngine = (engine: DiscordEngine) => (engine !== 'forbidden' && engine !== 'chromium-after-restart') || localStorage.getItem(TOLD) === engine;
export const rememberEngine = (engine: DiscordEngine) => localStorage.setItem(TOLD, engine);

/** A press into Discord's surface is a press beside whatever Wabi has open. The page itself never sees it. */
function pressedOutside(): void {
	const at = document.querySelector('.discord-stage') ?? document.body;
	for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) at.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true }));
}
