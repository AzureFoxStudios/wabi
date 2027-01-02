import { beforeEach, expect, mock, test } from 'bun:test';

mock.module('$app/environment', () => ({ browser: true, dev: false, building: false }));
let address = new URL('https://wabi.test/c/art');
/** What all windows of the browser share, and what only the window on the screen has. */
const kept = new Map<string, string>();
let ofWindow = new Map<string, string>();
const storage = (of: () => Map<string, string>) => ({ getItem: (key: string) => of().get(key) ?? null, setItem: (key: string, value: string) => void of().set(key, value), removeItem: (key: string) => void of().delete(key) });
const page: Record<string, unknown> = { get location() { return address; } };
Object.assign(globalThis, { localStorage: storage(() => kept), sessionStorage: storage(() => ofWindow), window: page });

let loads = 0;
/** The page loads. The address is worked out while the module does, so it must not need anything that comes later in the file. */
const load = () => import(`./serverUrl?load=${++loads}`) as Promise<typeof import('./serverUrl')>;
const newWindow = () => { ofWindow = new Map(); return load(); };
const NEXT = 'wabi.nextWindow.serverUrl';
const choose = (url: string) => { kept.set(NEXT, url); kept.set('wabi.nextWindow.remember', 'true'); kept.set('wabi.nextWindow.chosenAt', String(Date.now())); };
/** What versions until January 2027 kept, and ask again and again while they run. */
const chosenBefore = (url: string) => { kept.set('wabi.serverUrl', url); kept.set('wabi.serverUrlRemember', 'true'); kept.set('wabi.serverUrlCachedAt', String(Date.now())); };
beforeEach(() => { kept.clear(); ofWindow = new Map(); delete page.__TAURI_INTERNALS__; delete page.addEventListener; address = new URL('https://wabi.test/c/art'); });

test('a page belongs to the server it was opened at, whichever one is in use', async () => {
	const first = await newWindow();
	expect([first.resolveServerUrl().url, first.serverOfPage()]).toEqual(['https://wabi.test', 'https://wabi.test']);
	choose('https://other.test');
	const second = await newWindow();
	expect([second.resolveServerUrl().url, second.serverOfPage()]).toEqual(['https://other.test', 'https://wabi.test']);
	address = new URL('http://192.168.1.5:3000/');
	expect(second.serverOfPage()).toBe('http://192.168.1.5:3000');
});

test('the desktop app and the dev server are pages of no server', async () => {
	const { serverOfPage } = await newWindow();
	address = new URL('http://localhost:5173/');
	expect(serverOfPage()).toBeNull();
	for (const its of ['https://tauri.localhost/', 'tauri://localhost/']) {
		address = new URL(its);
		page.__TAURI_INTERNALS__ = {};
		expect(serverOfPage()).toBeNull();
	}
});

test('the app asks nobody before somebody has picked a server in it, and its drawer keeps its name', async () => {
	address = new URL('https://tauri.localhost/');
	page.__TAURI_INTERNALS__ = {};
	const app = await newWindow(), drawer = app.resolveServerUrl().url;
	// Notes written in the app before a server was picked are filed under this name.
	expect(drawer).toBe('https://wabi.chat');
	expect([app.noServerYet(), app.goesToNobody(`${drawer}/api/public/launch-page`), app.goesToNobody(drawer), app.goesToNobody('https://wabi.chat.test/api')]).toEqual([true, true, true, false]);
	app.setConfiguredServerUrl('https://mine.test', true);
	expect([app.noServerYet(), app.goesToNobody(`${drawer}/api/setup/status`)]).toEqual([false, false]);
	// Somebody whose server really has that name reaches it.
	app.setConfiguredServerUrl(drawer, true);
	expect(app.goesToNobody(`${drawer}/api/setup/status`)).toBe(false);
	// A page that a server delivers always has one.
	delete page.__TAURI_INTERNALS__;
	address = new URL('https://wabi.test/');
	kept.clear();
	expect((await newWindow()).noServerYet()).toBe(false);
});

test('a link brings one tab to its server, and the choice for all tabs stays until somebody makes a new one', async () => {
	choose('https://other.test');
	const { moveToServerAddress, resolveServerUrl, serverIsThisWindowsOnly, setConfiguredServerUrl, useServerInThisTab } = await newWindow();
	useServerInThisTab('https://wabi.test');
	expect([resolveServerUrl().url, kept.get(NEXT), serverIsThisWindowsOnly()]).toEqual(['https://wabi.test', 'https://other.test', true]);
	// Its server answers at another address: still only here.
	moveToServerAddress('https://two.wabi.test');
	expect([resolveServerUrl().url, kept.get(NEXT)]).toEqual(['https://two.wabi.test', 'https://other.test']);
	setConfiguredServerUrl('https://third.test', true);
	expect([resolveServerUrl().url, kept.get(NEXT), serverIsThisWindowsOnly()]).toEqual(['https://third.test', 'https://third.test', false]);
	moveToServerAddress('https://two.third.test');
	expect(kept.get(NEXT)).toBe('https://two.third.test');
});

test('another window that changes servers leaves this one where it is, also after a reload', async () => {
	for (const [remember, start] of [[true, 'https://a.test'], [true, null], [false, 'https://a.test']] as const) {
		kept.clear();
		if (start) choose(start);
		const first = await newWindow(), its = ofWindow, here = start ?? 'https://wabi.test';
		const second = await newWindow();
		second.setConfiguredServerUrl('https://b.test', remember);
		ofWindow = its;
		expect([first.resolveServerUrl().url, first.serverIsThisWindowsOnly()]).toEqual([here, true]);
		const again = await load();
		expect([again.resolveServerUrl().url, again.getConfiguredServerUrl()]).toEqual([here, start]);
		// Its community moves: only this window goes along.
		again.moveToServerAddress('https://a-two.test');
		expect([again.resolveServerUrl().url, kept.get(NEXT)]).toEqual(['https://a-two.test', remember ? 'https://b.test' : undefined]);
		// A new one starts where somebody last chose to be.
		expect((await newWindow()).resolveServerUrl().url).toBe(remember ? 'https://b.test' : 'https://wabi.test');
	}
});

/** The page's own events. `reload` is what a browser does: ask, let the page go, load the next one. */
const listeners = new Map<string, Set<(event: unknown) => void>>();
const fire = (type: string, event: unknown = {}) => { for (const listener of [...listeners.get(type) ?? []]) listener(event); };
const withEvents = () => { listeners.clear(); page.addEventListener = (type: string, listener: (event: unknown) => void) => void (listeners.get(type) ?? listeners.set(type, new Set()).get(type)!).add(listener); };
const ask = async (asked: boolean) => { fire('beforeunload', { defaultPrevented: asked }); await new Promise((resolve) => setTimeout(resolve, 5)); };
const reload = async () => { await ask(false); fire('pagehide'); listeners.clear(); return load(); };

test('a switch counts once the page goes: until then nothing is written, and a click back is enough', async () => {
	withEvents();
	choose('https://a.test');
	const first = await newWindow();
	let next: string | null = null;
	first.leavingFor.subscribe((server) => { next = server; });
	first.goToServerOnLoad('https://b.test');
	expect([first.resolveServerUrl().url, kept.get(NEXT), ofWindow.get('wabi.serverUrlOfTab'), next]).toEqual(['https://a.test', 'https://a.test', 'https://a.test', 'https://b.test'] as never);
	// Its community moves meanwhile. They still get where they wanted to go.
	first.moveToServerAddress('https://a-two.test');
	expect([first.resolveServerUrl().url, kept.get(NEXT)]).toEqual(['https://a-two.test', 'https://a-two.test']);
	const second = await reload();
	expect([second.resolveServerUrl().url, kept.get(NEXT)]).toEqual(['https://b.test', 'https://b.test']);
	second.goToServerOnLoad('https://c.test');
	second.goToServerOnLoad('https://b.test');
	const third = await reload();
	expect([third.resolveServerUrl().url, kept.get(NEXT)]).toEqual(['https://b.test', 'https://b.test']);
	third.goToServerOnLoad('https://a.test', true);
	expect([(await reload()).resolveServerUrl().url, kept.get(NEXT)]).toEqual(['https://a.test', 'https://b.test']);
});

test('a page the browser shows again after the way back is still on its own server', async () => {
	withEvents();
	choose('https://a.test');
	const window = await newWindow();
	window.goToServerOnLoad('https://b.test');
	fire('pagehide');
	expect(ofWindow.get('wabi.serverUrlOfTab')).toBe('https://b.test');
	fire('pageshow', { persisted: true });
	expect([ofWindow.get('wabi.serverUrlOfTab'), window.resolveServerUrl().url]).toEqual(['https://a.test', 'https://a.test']);
});

test('whoever was asked and stayed is not on the way any more, whoever was not asked still is', async () => {
	withEvents();
	choose('https://a.test');
	const window = await newWindow();
	let next: string | null = null;
	window.leavingFor.subscribe((server) => { next = server; });
	window.goToServerOnLoad('https://b.test');
	await ask(false);
	expect([window.stayedAfterAll(), next]).toEqual([false, 'https://b.test'] as never);
	window.goToServerOnLoad('https://b.test');
	await ask(true);
	expect([window.stayedAfterAll(), next, window.stayedAfterAll()]).toEqual([true, null, false]);
	expect((await reload()).resolveServerUrl().url).toBe('https://a.test');
});

test('the server somebody uses every day is not forgotten after 30 days', async () => {
	choose('https://a.test');
	const day = 24 * 60 * 60 * 1000;
	kept.set('wabi.nextWindow.chosenAt', String(Date.now() - 29 * day));
	const window = await newWindow();
	expect(Number(kept.get('wabi.nextWindow.chosenAt'))).toBeGreaterThan(Date.now() - day);
	kept.set('wabi.nextWindow.chosenAt', String(Date.now() - 29 * day));
	window.stillInUse();
	expect(Number(kept.get('wabi.nextWindow.chosenAt'))).toBeGreaterThan(Date.now() - day);
	// The app stayed open for longer than that, without a new connection.
	kept.set('wabi.nextWindow.chosenAt', String(Date.now() - 31 * day));
	window.stillInUse();
	expect(Number(kept.get('wabi.nextWindow.chosenAt'))).toBeGreaterThan(Date.now() - day);
	// A window on another server does not count.
	window.useServerInThisTab('https://b.test');
	kept.set('wabi.nextWindow.chosenAt', String(Date.now() - 31 * day));
	window.stillInUse();
	kept.set('wabi.nextWindow.chosenAt', String(Date.now() - 31 * day));
	expect((await newWindow()).resolveServerUrl().url).toBe('https://wabi.test');
});

test('a window from before comes along: what it kept for itself counts more than what another one chose', async () => {
	choose('https://b.test');
	ofWindow = new Map([['wabi.serverUrlSession', 'https://a.test']]);
	expect((await load()).resolveServerUrl().url).toBe('https://a.test');
	expect([...ofWindow]).toEqual([['wabi.serverUrlOfTab', 'https://a.test']]);
	ofWindow = new Map([['wabi.serverUrlOfTab', 'https://c.test']]);
	expect((await load()).resolveServerUrl().url).toBe('https://c.test');
});

test('a tab that still runs the version from before is left where it is, and so is its first reload', async () => {
	chosenBefore('https://a.test');
	const before = [...kept];
	const fresh = await newWindow();
	expect(fresh.resolveServerUrl().url).toBe('https://a.test');
	for (const remember of [true, false]) {
		fresh.setConfiguredServerUrl('https://b.test', remember);
		expect([...kept].filter(([key]) => !key.startsWith('wabi.nextWindow.'))).toEqual(before);
	}
	fresh.setConfiguredServerUrl('https://b.test', true);
	expect((await newWindow()).resolveServerUrl().url).toBe('https://b.test');
	// The old tab loads the new version. It is signed in, and has no note of its server.
	ofWindow = new Map();
	Object.assign(sessionStorage, { 'wabi_auth_token:https%3A%2F%2Fa.test': 'key' });
	try { expect((await load()).resolveServerUrl().url).toBe('https://a.test'); }
	finally { delete (sessionStorage as unknown as Record<string, unknown>)['wabi_auth_token:https%3A%2F%2Fa.test']; }
});

test('somebody who is asked about unsaved things and stays is not moved by a later reload', async () => {
	withEvents();
	choose('https://a.test');
	const window = await newWindow();
	window.goToServerOnLoad('https://b.test');
	await ask(true);
	expect([ofWindow.get('wabi.serverUrlOfTab'), kept.get(NEXT)]).toEqual(['https://a.test', 'https://a.test']);
	expect([(await reload()).resolveServerUrl().url, kept.get(NEXT)]).toEqual(['https://a.test', 'https://a.test']);
	// A slow page that somebody reloads once more still brings them there.
	withEvents();
	const slow = await newWindow();
	slow.goToServerOnLoad('https://b.test');
	await ask(false);
	expect((await reload()).resolveServerUrl().url).toBe('https://b.test');
});

test('a page that is still loading goes without a word, and gets there all the same', async () => {
	const { document } = globalThis;
	const loading = (readyState: string) => { Object.assign(globalThis, { document: { readyState } }); };
	/** A reload as the browser does it then: no `pagehide`. */
	const breakOff = async () => { await ask(false); listeners.clear(); return load(); };
	try {
		withEvents();
		choose('https://a.test');
		loading('interactive');
		const first = await newWindow();
		first.goToServerOnLoad('https://b.test');
		expect(first.resolveServerUrl().url).toBe('https://a.test');
		// Its community moves meanwhile. They still get where they wanted to go.
		first.moveToServerAddress('https://a-two.test');
		const second = await breakOff();
		expect([second.resolveServerUrl().url, kept.get(NEXT)]).toEqual(['https://b.test', 'https://b.test']);
		// A link brings only this window somewhere.
		withEvents();
		second.goToServerOnLoad('https://a.test', true);
		const third = await breakOff();
		expect([third.resolveServerUrl().url, kept.get(NEXT)]).toEqual(['https://a.test', 'https://b.test']);
		// Whoever stays is where they were, and so is a new window.
		withEvents();
		const stays = await load();
		stays.goToServerOnLoad('https://c.test');
		await ask(true);
		const still = await breakOff();
		expect([still.resolveServerUrl().url, kept.get(NEXT)]).toEqual(['https://a.test', 'https://b.test']);
		// The page has loaded before the next one came: from then on it is written down when it goes.
		withEvents();
		const slow = await load();
		slow.goToServerOnLoad('https://c.test');
		loading('complete');
		fire('load');
		expect([ofWindow.get('wabi.serverUrlOfTab'), kept.get(NEXT)]).toEqual(['https://a.test', 'https://b.test']);
		expect([(await reload()).resolveServerUrl().url, kept.get(NEXT)]).toEqual(['https://c.test', 'https://c.test']);
		// Where another window went in the meantime stands.
		withEvents();
		loading('interactive');
		const late = await load();
		late.goToServerOnLoad('https://d.test');
		choose('https://e.test');
		await ask(true);
		await breakOff();
		expect(kept.get(NEXT)).toBe('https://e.test');
	} finally { Object.assign(globalThis, { document }); }
});

test('without storage a window still stays where it is', async () => {
	const { sessionStorage } = globalThis;
	Object.assign(globalThis, { sessionStorage: { getItem() { throw new Error('blocked'); }, setItem() { throw new Error('blocked'); }, removeItem() { throw new Error('blocked'); } } });
	const { resolveServerUrl, useServerInThisTab } = await load();
	useServerInThisTab('https://a.test');
	choose('https://b.test');
	expect(resolveServerUrl().url).toBe('https://a.test');
	Object.assign(globalThis, { sessionStorage });
});

test('choosing a place on this page brings this window to the server of the page, not to another remembered one', async () => {
	withEvents();
	choose('https://other.test');
	const window = await newWindow();
	// Another place was pressed first, and its page is slow. The last choice counts.
	window.goToServerOnLoad('https://third.test');
	window.useServerForDestination('/test');
	const second = await reload();
	expect([second.resolveServerUrl().url, kept.get(NEXT), second.serverIsThisWindowsOnly()]).toEqual(['https://wabi.test', 'https://other.test', true]);
	withEvents();
	const third = await newWindow();
	third.goToServerOnLoad('https://third.test');
	third.useServerForDestination('https://friends.test/');
	expect([(await reload()).resolveServerUrl().url, kept.get(NEXT)]).toEqual(['https://other.test', 'https://other.test']);
});
