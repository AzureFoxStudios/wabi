/**
 * Game screenshots (desktop app): new pictures from one folder of this computer go into one
 * album by themselves, while Wabi is open and signed in to the album's server.
 *
 * The native side (`src-tauri/src/game_screenshots.rs`) keeps the folder and reads nothing
 * outside it. Only pictures newer than the moment of switching on are sent, never the ones
 * that were there before.
 */
import { invoke } from '@tauri-apps/api/core';
import { get, writable } from 'svelte/store';
import { addMediaAlbumItem } from '$lib/api';
import { RequestTimeoutError } from '$lib/apiRequest';
import { getAuthToken, getStoredDbUserId } from '$lib/authSession';
import { uploadAlbumFile } from '$lib/components/media-albums/mediaAlbumUpload';
import { confirmAlbumsAgreed } from '$lib/dm/dmE2eeState';
import { getServerUrl } from '$lib/serverUrl';
import { isDesktopTauri } from '$lib/tauri-platform';

export interface ScreenshotTarget {
	server: string;
	account: string;
	channelId: string;
	/** A DM or group: whether albums may be readable there is asked before every send. */
	conversation: boolean;
	albumId: number;
	albumName: string;
	/** Pictures changed after this (ms) are sent. */
	since: number;
}

export interface ScreenshotFolders {
	chosen: string | null;
	found: { game: string; path: string }[];
}

interface Screenshot { name: string; size: number; modified: number }

export type ScreenshotState = {
	target: ScreenshotTarget | null;
	sent: number;
	/** 'folder': it cannot be read. 'album': the server does not take pictures for this album. 'some': single files were given up. */
	problem: 'folder' | 'album' | 'some' | null;
};

const KEY = 'wabi.gameScreenshots.v2';
const EVERY_MS = 15_000;
const TRIES = 3;
const TYPES: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', bmp: 'image/bmp' };

function load(): ScreenshotTarget | null {
	try {
		const kept = JSON.parse(localStorage.getItem(KEY) ?? 'null') as ScreenshotTarget | null;
		return kept && typeof kept.albumId === 'number' && typeof kept.since === 'number' && kept.channelId ? kept : null;
	} catch {
		return null;
	}
}

export const screenshotState = writable<ScreenshotState>({ target: null, sent: 0, problem: null });

/** Pictures that failed, with how often. For this run of the app only. */
let failures = new Map<string, number>();
let sending = false;

function keep(target: ScreenshotTarget | null): void {
	try {
		if (target) localStorage.setItem(KEY, JSON.stringify(target));
		else localStorage.removeItem(KEY);
	} catch {
		// Without storage it lasts until Wabi closes.
	}
}

export const screenshotFolders = () => invoke<ScreenshotFolders>('game_screenshots_folders');
export const useScreenshotFolder = (path: string) => invoke<string>('game_screenshots_use', { path });
export const chooseScreenshotFolder = () => invoke<string | null>('game_screenshots_choose');

export function sendScreenshotsTo(album: { channelId: string; conversation: boolean; albumId: number; albumName: string }): void {
	const server = getServerUrl();
	const target = { ...album, server, account: String(getStoredDbUserId(server) ?? ''), since: Date.now() };
	failures = new Map();
	keep(target);
	screenshotState.set({ target, sent: 0, problem: null });
}

export function stopSendingScreenshots(): void {
	keep(null);
	screenshotState.set({ target: null, sent: 0, problem: null });
}

/** Another folder: its older pictures stay where they are too. */
export function screenshotFolderChanged(): void {
	const { target } = get(screenshotState);
	if (target) sendScreenshotsTo(target);
}

export async function sendNewScreenshots(): Promise<void> {
	const start = get(screenshotState).target;
	if (sending || !start) return;
	const isCurrent = () => {
		const now = get(screenshotState).target;
		const server = getServerUrl();
		return now?.albumId === start.albumId && now.channelId === start.channelId && now.server === server && now.account === String(getStoredDbUserId(server) ?? '') && !!getAuthToken(server);
	};
	if (!isCurrent()) return;
	sending = true;
	const say = (problem: ScreenshotState['problem']) => { if (isCurrent()) screenshotState.update((state) => ({ ...state, problem })); };
	try {
		let pictures: Screenshot[];
		try {
			pictures = await invoke<Screenshot[]>('game_screenshots_new', { since: start.since });
		} catch {
			return say('folder');
		}
		if (get(screenshotState).problem === 'folder') say(null);
		if (!pictures.length) return;
		if (start.conversation && !(await confirmAlbumsAgreed(start.channelId))) return say('album');
		for (const picture of pictures) {
			const key = JSON.stringify([picture.name, picture.size, picture.modified]);
			if (!isCurrent()) return;
			if ((failures.get(key) ?? 0) < TRIES) {
				try {
					await send(start, picture, isCurrent);
				} catch (error) {
					if (!isCurrent()) return;
					console.warn('[game screenshots] a picture was not sent', error);
					const status = (error as { status?: number })?.status;
					if (status === 403 || status === 404) return say('album');
					const tries = (failures.get(key) ?? 0) + 1;
					failures.set(key, tries);
					// The next one waits, so that `since` never passes a picture that may still go.
					if (tries < TRIES) return;
					say('some');
				}
				if (!isCurrent()) return;
			}
			const target = get(screenshotState).target;
			// Several pictures of the same moment are listed together; `since` moves on after the last.
			const last = !pictures.some((other) => other.modified === picture.modified && pictures.indexOf(other) > pictures.indexOf(picture));
			if (target && last) {
				const next = { ...target, since: Math.max(target.since, picture.modified) };
				keep(next);
				screenshotState.update((state) => ({ ...state, target: next }));
			}
		}
	} finally {
		sending = false;
	}
}

async function send(target: ScreenshotTarget, picture: Screenshot, isCurrent: () => boolean): Promise<void> {
	const bytes = await invoke<ArrayBuffer>('game_screenshots_read', { name: picture.name });
	const type = TYPES[picture.name.split('.').pop()?.toLowerCase() ?? ''] ?? 'application/octet-stream';
	const uploaded = await uploadAlbumFile(target.channelId, new File([bytes], picture.name, { type, lastModified: picture.modified }), isCurrent);
	const token = getAuthToken(target.server);
	if (!token || !isCurrent()) throw new Error('Upload context changed');
	await addMediaAlbumItem(token, target.albumId, {
		attachmentUrl: uploaded.fileUrl,
		attachmentName: uploaded.fileName,
		attachmentSize: uploaded.fileSize,
		attachmentMime: uploaded.mimeType,
		caption: null
	}, { isCurrent }).catch((error) => {
		// It is in the album, only the answer broke off. Another try would put it there twice.
		if (!(error instanceof RequestTimeoutError && error.begun)) throw error;
	});
	screenshotState.update((state) => ({ ...state, sent: state.sent + 1, problem: null }));
}

/** In the main window of the desktop app, once signed in. */
export function startGameScreenshots(): () => void {
	if (!isDesktopTauri()) return () => {};
	screenshotState.set({ target: load(), sent: 0, problem: null });
	const timer = setInterval(() => void sendNewScreenshots(), EVERY_MS);
	return () => clearInterval(timer);
}
