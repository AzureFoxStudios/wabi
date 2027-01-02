import { afterEach, expect, mock, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { get } from 'svelte/store';

mock.module('$app/environment', () => ({ browser: false, dev: false, building: false }));

// Not what this is about, and only the build tool can load them.
mock.module('$lib/socket', () => ({ currentChannel: { subscribe: () => () => {} }, getSocket: () => null }));
mock.module('./socketConnection', () => ({ socket: { subscribe: (run: (value: null) => void) => { run(null); return () => {}; } }, connected: { subscribe: () => () => {} }, getSocket: () => null }));
mock.module('$lib/wabidb', () => ({ getWabiDB: () => null }));
mock.module('./api', () => ({ createChannelApi: async () => null, deleteChannelApi: async () => {} }));

const { clearAuthSession, setAuthToken } = await import('./authSession');
const { getServerUrl } = await import('./serverUrl');
const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

// Two people use one device one after the other, in the same tab.
test('what somebody had open in the reader and the 3D viewer is gone when they sign out', async () => {
	const reader = await import('./readerWorkspace');
	const model = await import('./modelViewportTab');
	const { localFile } = await import('./fileLinks/localFiles');
	reader.openReaderDocument('diary.md', 'words of olga', { activate: false } as never);
	model.openTemporaryModelViewport(new File(['shape'], 'prototype.glb'), { activate: false });
	const address = get(model.modelViewportSelection)!.src;
	expect(get(reader.readerSelection)).not.toBeNull();
	expect(localFile(address)).toBeDefined();
	// Another window signed out of another server.
	clearAuthSession('https://another.example');
	expect(get(reader.readerSelection)).not.toBeNull();
	clearAuthSession(getServerUrl());
	expect(get(reader.readerSelection)).toBeNull();
	expect(get(reader.readerHistory)).toEqual([]);
	expect(get(model.modelViewportSelection)).toBeNull();
	expect(get(model.modelViewportHistory)).toEqual([]);
	expect(localFile(address)).toBeUndefined();
});

test('so are the project files and the names of files that were sent', async () => {
	const lore = await import('./loreStore');
	const { incomingFileOffers, transferHistory } = await import('./p2pFileTransfer');
	lore.loreRepo.set({ name: 'secret' } as never);
	lore.loreFiles.set([{ path: 'secret.txt' } as never]);
	lore.loreFileDiff.set('secret words');
	transferHistory.set([{ fileName: 'secret.txt' } as never]);
	incomingFileOffers.set([{ fileName: 'secret.txt' } as never]);
	clearAuthSession(getServerUrl());
	expect([get(lore.loreRepo), get(lore.loreFiles), get(lore.loreFileDiff), get(transferHistory), get(incomingFileOffers)]).toEqual([null, [], null, [], []]);
});

test('and the pictures that wait for a whiteboard', async () => {
	const { openWhiteboardSurface, queueWhiteboardImport, whiteboardPendingImports, whiteboardSurfaces } = await import('./whiteboard/whiteboardSurface');
	openWhiteboardSurface('dm-user-1-user-2');
	queueWhiteboardImport('dm-user-1-user-2', new File(['screen'], 'screen.png'), 'capture');
	clearAuthSession('https://another.example');
	expect(Object.keys(get(whiteboardPendingImports))).toEqual(['dm-user-1-user-2']);
	clearAuthSession(getServerUrl());
	expect([get(whiteboardSurfaces), get(whiteboardPendingImports)]).toEqual([{}, {}]);
});

test('and the names of rooms and of the people somebody has a private chat with', async () => {
	const { channels, currentChannel, pinnedChannels, _updatePinnedChannels, NO_ROOM_YET } = await import('./channelStore');
	const layout = await import('./layoutStoreStates');
	const { forgetAccountPlaces } = await import('./accountPlaces');
	channels.set([{ id: 'ch_1', name: 'secret-plans', type: 'text', pinned: true, isPinned: true } as never]);
	_updatePinnedChannels();
	currentChannel.set('ch_1');
	layout.selectedDmChannelId.set('dm-user-1-user-2');
	layout.dmOtherUser.set({ username: 'secret friend' } as never);
	layout.selectedGroupChannel.set({ id: 'g', name: 'secret group' } as never);
	forgetAccountPlaces();
	expect(get(channels)).toEqual([]);
	expect(get(pinnedChannels)).toEqual([]);
	expect(get(currentChannel)).toBe(NO_ROOM_YET);
	expect([get(layout.selectedDmChannelId), get(layout.dmOtherUser), get(layout.selectedGroupChannel)]).toEqual([null, null, null]);
	// The live connection calls it for a sign-out of its own server only.
	const core = readFileSync(new URL('./socketConnectionCore.ts', import.meta.url), 'utf8');
	const signedOut = core.slice(core.indexOf('onAuthSessionCleared((server) => {'), core.indexOf('/** Another account or another server'));
	const forgets = signedOut.indexOf('forgetAccountPlaces();');
	expect(signedOut.indexOf('if (this.messagesOf?.startsWith(`${server}|`)) {')).toBeGreaterThan(-1);
	expect(forgets).toBeGreaterThan(signedOut.indexOf('messagesOf?.startsWith'));
	// Not behind the question for the connection: a sign-out can have ended that already.
	expect(forgets).toBeLessThan(signedOut.indexOf('!== server) return;'));
});

test('a theme that was asked for before a sign-out does not dress the next person', async () => {
	const root = { style: { setProperty() {}, removeProperty() {} }, dataset: {}, classList: { add() {}, remove() {}, toggle() {} }, setAttribute() {}, removeAttribute() {} };
	const saved = { document: globalThis.document, getComputedStyle: globalThis.getComputedStyle };
	globalThis.document = { documentElement: root, getElementById: () => ({ textContent: '', remove() {} }) } as unknown as Document;
	globalThis.getComputedStyle = (() => ({ getPropertyValue: () => '' })) as unknown as typeof getComputedStyle;
	try {
		const { initializeTheme } = await import('./theme/initTheme');
		const { themeStore } = await import('./theme/themeStore');
		let answer = (_: Response) => {};
		globalThis.fetch = (() => new Promise<Response>((resolve) => { answer = resolve; })) as unknown as typeof fetch;
		themeStore.setThemeId('blue');
		setAuthToken('of-olga');
		const asked = initializeTheme(true);
		await Bun.sleep(0);
		clearAuthSession();
		answer(Response.json({ theme_id: 'light', uniform_font_enabled: false }));
		await asked;
		expect(get(themeStore).themeId).toBe('blue');
	} finally { Object.assign(globalThis, saved); }
});

/** The real service worker with caches that remember, and a server that can go away. */
function serviceWorker(old: Record<string, Response> = {}, own: Record<string, Response> = {}) {
	const handlers = new Map<string, (event: unknown) => void>();
	const stores = new Map<string, Map<string, Response>>([['shell-cache-old', new Map(Object.entries(old))], ['shell-cache-unversioned', new Map(Object.entries(own))]]);
	const key = (request: string | { url: string }) => (typeof request === 'string' ? request : new URL(request.url).pathname);
	const open = async (name: string) => {
		if (!stores.has(name)) stores.set(name, new Map());
		const store = stores.get(name)!;
		return {
			put: async (request: string, response: Response) => { store.set(key(request), response); },
			match: async (request: string) => {
				const kept = store.get(key(request)), copy = kept?.clone();
				if (copy) Object.defineProperty(copy, 'url', { value: kept!.url });
				return copy;
			},
			delete: async (request: string) => store.delete(key(request)),
		};
	};
	const pages = new Map<string, Response>();
	vm.runInNewContext(readFileSync(new URL('../../static/sw.js', import.meta.url), 'utf8'), {
		self: { location: { origin: 'https://wabi.test' }, clients: { claim: async () => {}, matchAll: async () => [] }, addEventListener: (name: string, handler: (event: unknown) => void) => handlers.set(name, handler) },
		URL, Response, Request, Promise, console, setTimeout: () => 0,
		fetch: async (request: { url: string }) => {
			const page = pages.get(new URL(request.url).pathname);
			if (!page) throw new TypeError('no connection');
			const answer = page.clone();
			Object.defineProperty(answer, 'type', { value: 'basic' });
			answer.clone = () => page.clone();
			return answer;
		},
		caches: { open, keys: async () => [...stores.keys()], delete: async (name: string) => stores.delete(name), match: async () => undefined },
	});
	const visit = async (path: string) => {
		let answer: Promise<Response> | undefined;
		const waits: Promise<unknown>[] = [];
		handlers.get('fetch')!({ request: { url: `https://wabi.test${path}`, method: 'GET', mode: 'navigate', headers: new Headers() }, respondWith: (value: Promise<Response>) => { answer = value; }, waitUntil: (work: Promise<unknown>) => waits.push(work) });
		const text = answer ? await (await answer).text() : null;
		await Promise.all(waits);
		return text;
	};
	const activate = async () => {
		let work: Promise<unknown> | undefined;
		handlers.get('activate')!({ waitUntil: (value: Promise<unknown>) => { work = value; } });
		await work;
	};
	return { pages, visit, activate, stores };
}
const html = (text: string) => new Response(text, { headers: { 'content-type': 'text/html; charset=utf-8' } });

test('the service worker keeps the app as the start page, never a file or an answer opened in a tab', async () => {
	const sw = serviceWorker({}, { '/': html('the app') });
	sw.pages.set('/', html('the app'));
	expect(await sw.visit('/')).toBe('the app');
	sw.pages.set('/uploads/a.png', new Response('private picture', { headers: { 'content-type': 'image/png' } }));
	sw.pages.set('/uploads/a.html', html('private page'));
	sw.pages.set('/api/user/export', html('private answer'));
	sw.pages.set('/logo.svg', new Response('drawing', { headers: { 'content-type': 'image/svg+xml' } }));
	for (const path of ['/uploads/a.png?lk=1&ls=signed', '/uploads/a.html', '/api/user/export', '/logo.svg']) await sw.visit(path);
	const shell = [...sw.stores.entries()].find(([name]) => name === 'shell-cache-unversioned')![1];
	expect(await shell.get('/')!.clone().text()).toBe('the app');
	expect([...shell.keys()]).toEqual(['/']);
	// Without a connection the start page is the app, and a file does not pretend to be it.
	sw.pages.clear();
	expect(await sw.visit('/')).toBe('the app');
	expect(await sw.visit('/uploads/a.png?lk=1&ls=signed')).not.toBe('the app');
});

test('a private file that an older service worker kept as the start page is thrown away', async () => {
	const picture = new Response('private picture', { headers: { 'content-type': 'image/png' } });
	const page = html('private page');
	Object.defineProperty(page, 'url', { value: 'https://wabi.test/uploads/a.html?lk=1&ls=signed' });
	for (const kept of [picture, page]) {
		const sw = serviceWorker({ '/': kept, '/offline.html': html('offline') });
		await sw.activate();
		expect([...sw.stores.get('shell-cache-old')!.keys()]).toEqual(['/offline.html']);
	}
	const sound = serviceWorker({ '/': html('the app') });
	await sound.activate();
	expect([...sound.stores.get('shell-cache-old')!.keys()]).toEqual(['/']);
});
