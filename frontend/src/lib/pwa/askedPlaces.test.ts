import { beforeEach, expect, mock, test } from 'bun:test';
import { writable } from 'svelte/store';

const channels = writable<any[]>([]);
const connected = writable(false);
const opened: string[] = [], said: string[] = [];
let elsewhere: string | null = null;
mock.module('$app/environment', () => ({ browser: true }));
mock.module('$lib/channelStore', () => ({ channels }));
mock.module('$lib/socketConnection', () => ({ connected }));
mock.module('$lib/serverUrl', () => ({ getServerUrl: () => 'https://wabi.test' }));
mock.module('$lib/navigateToRef', () => ({ navigateToRef: async () => {} }));
mock.module('$lib/layoutStore', () => ({ layoutStore: {} }));
mock.module('$lib/socket', () => ({ joinChannel: () => {} }));
mock.module('$lib/channelNavigation', () => ({ openChannel: (id: string) => void opened.push(id) }));
mock.module('$lib/pendingServerNavigation', () => ({ consumePendingChannelNavigation: () => { const id = elsewhere; elsewhere = null; return id; } }));
mock.module('$lib/toast', () => ({ toast: (text: string) => void said.push(text) }));
mock.module('$lib/i18n', () => ({ _: writable((key: string) => key) }));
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
