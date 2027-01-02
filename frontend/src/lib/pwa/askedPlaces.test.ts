import { afterAll, beforeEach, expect, mock, test } from 'bun:test';
import { get, writable } from 'svelte/store';

const channels = writable<any[]>([]);
const currentChannel = writable('general');
const connected = writable(false);
const opened: string[] = [], said: string[] = [], went: any[] = [], switched: string[] = [];
let elsewhere: string | null = null;
/** The server in use, and the one whose address the page has. */
let server = 'https://wabi.test', own: string | null = 'https://wabi.test';
/** The room of each work, as the server would say it. */
let findWorkRoom: (id: string) => Promise<string | null> = async () => null;
/** The places on the map: what the server has, and what this app read last. */
let onMap: string[] | null = [], known: string[] = [], mapReads = 0;
const placeRegistryLoaded = writable(false);
mock.module('$app/environment', () => ({ browser: true }));
mock.module('$lib/channelStore', () => ({ channels, currentChannel }));
mock.module('$lib/socketConnection', () => ({ connected }));
mock.module('$lib/serverUrl', () => ({ getServerUrl: () => server, serverOfPage: () => own }));
mock.module('$lib/savedServerActions', () => ({ switchToSavedServer: (url: string, onlyHere?: boolean) => void switched.push(onlyHere ? url : `for every tab: ${url}`) }));
mock.module('$lib/galleryRef', () => ({ findWorkRoom: (id: string) => findWorkRoom(id) }));
mock.module('$lib/placeRegistry', () => ({
	placeRegistryLoaded,
	getPlaceById: (id: string) => known.find((place) => place === id),
	loadPlaceRegistry: async (again = false) => {
		if (!again && known.length) return;
		mapReads += 1;
		known = [...(onMap ?? [])];
		placeRegistryLoaded.set(onMap !== null);
	}
}));
mock.module('$lib/navigateToRef', () => ({ navigateToRef: async (target: { kind: string }) => { opened.push(target.kind); went.push(target); } }));
mock.module('$lib/layoutStore', () => ({ layoutStore: {} }));
mock.module('$lib/socket', () => ({ joinChannel: () => {} }));
mock.module('$lib/channelNavigation', () => ({ openChannel: (id: string) => void opened.push(id) }));
mock.module('$lib/pendingServerNavigation', () => ({ consumePendingChannelNavigation: () => { const id = elsewhere; elsewhere = null; return id; } }));
mock.module('$lib/whereNow', () => ({ whereNow: () => `${server} ${get(currentChannel)}` }));
mock.module('$lib/toast', () => ({ toast: (text: string) => void said.push(text) }));
mock.module('$lib/i18n', () => ({ _: writable((key: string) => key) }));
const presses = new Set<(event: any) => void>();
const page = Object.getOwnPropertyDescriptor(globalThis, 'document');
Object.defineProperty(globalThis, 'document', { configurable: true, writable: true, value: { addEventListener: (_: string, run: any) => presses.add(run), removeEventListener: (_: string, run: any) => presses.delete(run) } });
afterAll(() => { if (page) Object.defineProperty(globalThis, 'document', page); else delete (globalThis as any).document; });
const { askForPlace, consumeWabiNavFromLocation, startAskedPlaces } = await import('./deepLink');
const { forgetAskedPlace, placeWasAsked } = await import('$lib/askedPlace');

const ROOMS = [{ id: 'general', type: 'text' }, { id: 'garden', type: 'text' }];
const soon = () => new Promise((resolve) => setTimeout(resolve, 5));
beforeEach(() => {
	channels.set([]); connected.set(false); currentChannel.set('general'); placeRegistryLoaded.set(false);
	opened.length = said.length = went.length = switched.length = mapReads = 0;
	elsewhere = null; server = own = 'https://wabi.test'; onMap = []; known = [];
	findWorkRoom = async () => null;
	forgetAskedPlace();
});
/** The app with these rooms on screen. */
async function shell(...rooms: Array<{ id: string; type: string }>) {
	const stop = startAskedPlaces();
	connected.set(true);
	channels.set([...ROOMS, ...rooms]);
	await soon();
	return stop;
}
const work = (channelId: string, workId = 'album-alb_1-item-item_2') => ({ kind: 'gallery_work' as const, channelId, workId });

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
	// Under a cover: this press opened the cover, and the next one is for the link.
	expect(await press(`https://wabi.test${work}`, { defaultPrevented: true })).toBe(false);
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

test('a gallery link that names another room finds the one the work is in', async () => {
	const homes: Record<string, string> = { 'album-alb_1-item-item_2': 'art', 'album-alb_5-item-item_1': 'secret' };
	findWorkRoom = async (id) => homes[id] ?? null;
	const stop = await shell({ id: 'art', type: 'gallery' });
	askForPlace(work('general')); // where somebody came from when they copied it
	await soon();
	expect(went).toEqual([work('art')]);
	askForPlace(work('general', 'album-alb_5-item-item_1')); // its room is closed to this account
	await soon();
	askForPlace(work('general', 'album-alb_7-item-item_1')); // its album is gone
	await soon();
	expect(said).toEqual(['messages.jump.no_room', 'messages.jump.no_room']);
	findWorkRoom = async () => { throw new TypeError('Failed to fetch'); };
	askForPlace(work('general'));
	await soon();
	expect(said.at(-1)).toBe('messages.jump.work_failed');
	expect(went).toHaveLength(1);
	stop();
});

test('a link pressed for one server is not opened on another one chosen before signing in', async () => {
	askForPlace(work('art'));
	server = 'https://other.test';
	const stop = await shell({ id: 'art', type: 'gallery' });
	expect([went, said]).toEqual([[], []]);
	stop();
});

test('of two links the last one opens, also when the first is looked up for longer', async () => {
	const answers: Array<(room: string) => void> = [];
	findWorkRoom = () => new Promise((resolve) => { answers.push(resolve); });
	const stop = await shell({ id: 'art', type: 'gallery' });
	askForPlace(work('general', 'album-alb_1-item-item_1'));
	askForPlace(work('general'));
	await soon();
	answers[1]('art');
	await soon();
	answers[0]('art');
	await soon();
	expect(went).toEqual([work('art')]);
	stop();
});

test('whoever went on while the room was looked up stays where they are', async () => {
	let answer!: (room: string) => void;
	findWorkRoom = () => new Promise((resolve) => { answer = resolve; });
	const stop = await shell({ id: 'art', type: 'gallery' });
	askForPlace(work('general'));
	await soon();
	currentChannel.set('garden');
	answer('art');
	await soon();
	expect([went, said]).toEqual([[], []]);
	stop();
});

test('a place that was taken off the map says so, and one that was added since opens', async () => {
	const stop = await shell();
	const go = async (placeId: string) => { askForPlace({ kind: 'place', placeId }); await soon(); };
	onMap = ['gate'];
	await go('gate');
	expect([went, said, mapReads]).toEqual([[{ kind: 'place', placeId: 'gate' }], [], 1]);
	await go('old-oak');
	expect(said).toEqual(['messages.jump.place_gone']);
	expect(went).toHaveLength(1);
	onMap = ['gate', 'pier'];
	await go('pier');
	expect(went.at(-1)).toEqual({ kind: 'place', placeId: 'pier' });
	// The places cannot be read: nobody knows that it is gone, and the map says what is wrong.
	onMap = null;
	await go('old-oak');
	expect(went.at(-1)).toEqual({ kind: 'place', placeId: 'old-oak' });
	expect(said).toHaveLength(1);
	// Something else was asked for while the map was being read: that one stays.
	onMap = ['gate', 'mill'];
	const before = went.length;
	askForPlace({ kind: 'place', placeId: 'mill' });
	askForPlace({ kind: 'channel', channelId: 'garden' });
	await soon();
	expect([went.length, opened.at(-1)]).toEqual([before, 'garden']);
	stop();
});

test('a link opened while another server is in use goes over to its own, and is read there', () => {
	let href = 'https://wabi.test/c/art?ref=gallery_work%3Aalbum-alb_1-item-item_2';
	(globalThis as any).window = {
		location: { get href() { return href; }, get search() { return new URL(href).search; } },
		history: { state: null, replaceState: (_state: unknown, _title: string, to: string) => { href = new URL(to, href).href; } }
	};
	try {
		server = 'https://other.test';
		expect(consumeWabiNavFromLocation()).toBeNull();
		expect(switched).toEqual(['https://wabi.test']);
		expect(href).toContain('/c/art?ref='); // it is still there when the page has loaded again
		server = 'https://wabi.test';
		expect(consumeWabiNavFromLocation()).toEqual(work('art'));
		expect(href).toBe('https://wabi.test/');
		// The page of a wiki and the like are copied links too.
		server = 'https://other.test';
		href = 'https://wabi.test/?wabiNav=wiki_page&channelId=handbook&pageId=page_12';
		expect(consumeWabiNavFromLocation()).toBeNull();
		expect(switched).toHaveLength(2);
		// A note is kept in this browser under the server in use, so there is nowhere to go over to.
		href = 'https://wabi.test/c/?ref=note%3An1';
		expect(consumeWabiNavFromLocation()).toEqual({ kind: 'own', what: 'note', id: 'n1' });
		expect(switched).toHaveLength(2);
		// A notification is about the server in use.
		href = 'https://wabi.test/?wabiNav=channel&channelId=garden';
		expect(consumeWabiNavFromLocation()).toMatchObject({ kind: 'channel', channelId: 'garden' });
		// The desktop app's page is no server's own.
		own = null;
		href = 'https://tauri.localhost/c/art?ref=gallery_work%3Aalbum-alb_1-item-item_2';
		expect(consumeWabiNavFromLocation()).toEqual(work('art'));
		expect(switched).toHaveLength(2);
	} finally {
		delete (globalThis as any).window;
	}
});
