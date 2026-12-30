import { afterAll, beforeEach, expect, mock, test } from 'bun:test';
import { writable } from 'svelte/store';

const channels = writable<any[]>([]);
const connected = writable(false);
const opened: string[] = [], said: string[] = [];
let elsewhere: string | null = null;
mock.module('$app/environment', () => ({ browser: true }));
mock.module('$lib/channelStore', () => ({ channels }));
mock.module('$lib/socketConnection', () => ({ connected }));
mock.module('$lib/serverUrl', () => ({ getServerUrl: () => 'https://wabi.test' }));
mock.module('$lib/navigateToRef', () => ({ navigateToRef: async (target: { kind: string }) => void opened.push(target.kind) }));
mock.module('$lib/layoutStore', () => ({ layoutStore: {} }));
mock.module('$lib/socket', () => ({ joinChannel: () => {} }));
mock.module('$lib/channelNavigation', () => ({ openChannel: (id: string) => void opened.push(id) }));
mock.module('$lib/pendingServerNavigation', () => ({ consumePendingChannelNavigation: () => { const id = elsewhere; elsewhere = null; return id; } }));
mock.module('$lib/toast', () => ({ toast: (text: string) => void said.push(text) }));
mock.module('$lib/i18n', () => ({ _: writable((key: string) => key) }));
const presses = new Set<(event: any) => void>();
const page = Object.getOwnPropertyDescriptor(globalThis, 'document');
Object.defineProperty(globalThis, 'document', { configurable: true, writable: true, value: { addEventListener: (_: string, run: any) => presses.add(run), removeEventListener: (_: string, run: any) => presses.delete(run) } });
afterAll(() => { if (page) Object.defineProperty(globalThis, 'document', page); else delete (globalThis as any).document; });
const { askForPlace, startAskedPlaces } = await import('./deepLink');
const { forgetAskedPlace, placeWasAsked } = await import('$lib/askedPlace');

const ROOMS = [{ id: 'general', type: 'text' }, { id: 'garden', type: 'text' }];
const soon = () => new Promise((resolve) => setTimeout(resolve, 5));
beforeEach(() => { channels.set([]); connected.set(false); opened.length = said.length = 0; elsewhere = null; forgetAskedPlace(); });

test('a room asked for before the app is there waits for the main screen, the connection and the rooms', async () => {
	askForPlace({ kind: 'channel', channelId: 'garden' });
	expect(placeWasAsked()).toBe(true);
	const stop = startAskedPlaces();
	channels.set(ROOMS); // kept from the last visit, nothing is connected yet
	await soon();
	expect(opened).toEqual([]);
	connected.set(true);
	channels.set(ROOMS);
	// The start of the connection puts its own room on screen in the same breath.
	expect(opened).toEqual([]);
	await soon();
	expect(opened).toEqual(['garden']);
	channels.set(ROOMS);
	await soon();
	expect(opened).toEqual(['garden']);
	askForPlace({ kind: 'channel', channelId: 'general' }); // and from now on at once
	expect(opened).toEqual(['garden', 'general']);
	stop();
});

test('the last of two wins, and a room of another server comes after what was pressed here', async () => {
	askForPlace({ kind: 'channel', channelId: 'general' });
	askForPlace({ kind: 'channel', channelId: 'garden' });
	elsewhere = 'general';
	const stop = startAskedPlaces();
	connected.set(true);
	channels.set(ROOMS);
	await soon();
	expect(opened).toEqual(['garden']);
	stop();
});

test('a room pressed on another server opens there', async () => {
	elsewhere = 'garden';
	const stop = startAskedPlaces();
	expect(placeWasAsked()).toBe(true);
	connected.set(true);
	channels.set(ROOMS);
	await soon();
	expect(opened).toEqual(['garden']);
	stop();
});

test('a room this account cannot open says so', async () => {
	askForPlace({ kind: 'channel', channelId: 'gone' });
	const stop = startAskedPlaces();
	connected.set(true);
	channels.set(ROOMS);
	await soon();
	expect(opened).toEqual([]);
	expect(said).toEqual(['messages.jump.no_room']);
	stop();
});

test('signing out before the rooms came forgets the request', async () => {
	askForPlace({ kind: 'channel', channelId: 'garden' });
	startAskedPlaces()();
	connected.set(true);
	channels.set(ROOMS);
	await soon();
	const stop = startAskedPlaces();
	await soon();
	expect(opened).toEqual([]);
	stop();
});

test('a copied link pressed in the app opens here; one held with Ctrl or of another server is left to the browser', async () => {
	const stop = startAskedPlaces();
	connected.set(true);
	channels.set([...ROOMS, { id: 'art', type: 'gallery' }]);
	await soon();
	/** Whether the app took the press. */
	const press = async (href: string, keys = {}) => {
		let taken = false;
		const url = new URL(href);
		const event = { button: 0, defaultPrevented: false, ...keys, target: { closest: () => ({ href, origin: url.origin }) }, preventDefault: () => { taken = true; } };
		for (const run of presses) run(event);
		await soon();
		return taken;
	};
	const work = '/c/art?ref=gallery_work%3Aalbum-alb_1-item-item_2';
	expect(await press(`https://wabi.test${work}`)).toBe(true);
	expect(opened).toEqual(['gallery_work']);
	expect(await press(`https://wabi.test${work}`, { ctrlKey: true })).toBe(false);
	expect(await press(`https://other.test${work}`)).toBe(false);
	expect(await press('https://wabi.test/privacy')).toBe(false);
	expect(opened).toEqual(['gallery_work']);
	expect(said).toEqual([]);
	// A room this account does not have: it says so and does not wait for it in silence.
	expect(await press('https://wabi.test/c/secret?ref=forum_post%3Apost_1')).toBe(true);
	expect(said).toEqual(['messages.jump.no_room']);
	expect(opened).toEqual(['gallery_work']);
	stop();
	expect(presses.size).toBe(0);
});

test('a copied link the app was opened with goes to its room, and says when that is closed to this account', async () => {
	for (const channelId of ['art', 'secret']) {
		askForPlace({ kind: 'gallery_work', channelId, workId: 'album-alb_1-item-item_2' });
		const stop = startAskedPlaces();
		connected.set(true);
		channels.set([...ROOMS, { id: 'art', type: 'gallery' }]);
		await soon();
		stop();
	}
	expect(opened).toEqual(['gallery_work']);
	expect(said).toEqual(['messages.jump.no_room']);
});
