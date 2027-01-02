/** Which screenshots are sent, where to, and when it stops. The computer and the server are pretended. */
import { afterAll, beforeEach, expect, mock, test } from 'bun:test';
import { get } from 'svelte/store';
import { RequestTimeoutError } from './apiRequest';

let server = 'https://a.invalid', account = 7, token: string | null = 't', agreed = true;
let folder: { name: string; size: number; modified: number }[] | null = [];
let refuse: ((name: string) => unknown) | null = null;
/** The picture is added, but the answer does not get through. */
let lost: Error | null = null;
const uploaded: string[] = [], added: [number, string][] = [];
const kept = new Map<string, string>();
const before = globalThis.localStorage;
globalThis.localStorage = { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v), removeItem: (k: string) => void kept.delete(k) } as unknown as Storage;
afterAll(() => { globalThis.localStorage = before; mock.restore(); });

mock.module('@tauri-apps/api/core', () => ({
	invoke: async (command: string, args: { since: number; name: string }) => {
		if (command === 'game_screenshots_read') return new TextEncoder().encode(args.name).buffer;
		if (command !== 'game_screenshots_new') throw new Error(command);
		if (!folder) throw new Error('gone');
		return folder.filter((one) => one.modified > args.since);
	}
}));
mock.module('$lib/api', () => ({ addMediaAlbumItem: async (_token: string, album: number, item: { attachmentName: string }) => { added.push([album, item.attachmentName]); if (lost) throw lost; } }));
mock.module('$lib/authSession', () => ({ getAuthToken: () => token, getStoredDbUserId: () => account }));
mock.module('$lib/components/media-albums/mediaAlbumUpload', () => ({
	uploadAlbumFile: async (_room: string, file: File) => {
		uploaded.push(file.name);
		const error = refuse?.(file.name);
		if (error) throw error;
		return { fileUrl: '/u/' + file.name, fileName: file.name, fileSize: file.size, mimeType: file.type };
	}
}));
mock.module('$lib/dm/dmE2eeState', () => ({ confirmAlbumsAgreed: async () => agreed }));
mock.module('$lib/serverUrl', () => ({ getServerUrl: () => server }));
mock.module('$lib/tauri-platform', () => ({ isDesktopTauri: () => true }));

const { sendNewScreenshots, sendScreenshotsTo, screenshotState, startGameScreenshots, stopSendingScreenshots } = await import('./gameScreenshotPipe');
const album = { channelId: 'ch_1', conversation: false, albumId: 5, albumName: 'Raid night' };
const later = (name: string, ms = 1000) => ({ name, size: 1, modified: Date.now() + ms });

beforeEach(() => {
	server = 'https://a.invalid'; account = 7; token = 't'; agreed = true; folder = []; refuse = lost = null;
	uploaded.length = 0; added.length = 0;
	stopSendingScreenshots();
});

test('nothing is sent until an album is chosen, and the older pictures never are', async () => {
	folder = [{ name: 'old.png', size: 1, modified: Date.now() - 60_000 }];
	await sendNewScreenshots();
	sendScreenshotsTo(album);
	folder.push(later('new.png'));
	await sendNewScreenshots();
	await sendNewScreenshots();
	expect(added).toEqual([[5, 'new.png']]);
	expect(get(screenshotState).sent).toBe(1);
});

test('a picture whose answer broke off halfway is in the album, so it does not go there again', async () => {
	sendScreenshotsTo(album);
	folder = [later('one.png')];
	lost = new RequestTimeoutError(true);
	await sendNewScreenshots();
	await sendNewScreenshots();
	expect(added).toEqual([[5, 'one.png']]);
	expect(get(screenshotState)).toMatchObject({ sent: 1, problem: null });
});

test('after a restart it goes on where it was, without sending anything twice', async () => {
	sendScreenshotsTo(album);
	folder = [later('one.png')];
	await sendNewScreenshots();
	startGameScreenshots()();
	folder.push(later('two.png', 2000));
	await sendNewScreenshots();
	expect(added.map(([, name]) => name)).toEqual(['one.png', 'two.png']);
});

test('another server, another account or signed out: nothing goes anywhere', async () => {
	sendScreenshotsTo(album);
	folder = [later('private.png')];
	server = 'https://b.invalid';
	await sendNewScreenshots();
	server = 'https://a.invalid'; account = 8;
	await sendNewScreenshots();
	account = 7; token = null;
	await sendNewScreenshots();
	expect(uploaded).toEqual([]);
});

test('a private conversation takes them only while everybody agreed to readable albums', async () => {
	agreed = false;
	sendScreenshotsTo({ ...album, conversation: true });
	folder = [later('one.png')];
	await sendNewScreenshots();
	expect(uploaded).toEqual([]);
	expect(get(screenshotState).problem).toBe('album');
	agreed = true;
	await sendNewScreenshots();
	expect(added.length).toBe(1);
});

test('one that keeps failing is given up after three tries, and the next one still goes', async () => {
	sendScreenshotsTo(album);
	const at = Date.now() + 1000;
	folder = [{ name: 'bad.png', size: 1, modified: at }, { name: 'good.png', size: 1, modified: at }];
	refuse = (name) => (name === 'bad.png' ? new Error('no') : null);
	for (let i = 0; i < 5; i += 1) await sendNewScreenshots();
	expect(uploaded).toEqual(['bad.png', 'bad.png', 'bad.png', 'good.png']);
	expect(added).toEqual([[5, 'good.png']]);
});

test('stopping while one is on its way leaves the album alone', async () => {
	sendScreenshotsTo(album);
	folder = [later('one.png')];
	refuse = () => { stopSendingScreenshots(); return null; };
	await sendNewScreenshots();
	expect(added).toEqual([]);
	expect(get(screenshotState).target).toBeNull();
});

test('a folder that is gone is said, and it goes on when it is back', async () => {
	sendScreenshotsTo(album);
	folder = null;
	await sendNewScreenshots();
	expect(get(screenshotState).problem).toBe('folder');
	folder = [];
	await sendNewScreenshots();
	expect(get(screenshotState).problem).toBeNull();
});
