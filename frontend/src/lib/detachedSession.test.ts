import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { get } from 'svelte/store';

mock.module('$app/environment', () => ({ browser: true, building: false, dev: false }));

const SERVER = 'https://a.example';
const jwt = (name: string, seconds: number) => `h.${btoa(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + seconds }))}.${name.padEnd(12, '_')}`;

class Storage {
	private items = new Map<string, string>();
	getItem = (key: string) => this.items.get(key) ?? null;
	setItem = (key: string, value: string) => { (this as Record<string, unknown>)[key] = value; this.items.set(key, value); };
	removeItem = (key: string) => { delete (this as Record<string, unknown>)[key]; this.items.delete(key); };
	get size() { return this.items.size; }
}

type Listener = (event: unknown) => void;
class FakeWindow {
	screen = { availWidth: 1920 };
	innerWidth = 460;
	innerHeight = 720;
	screenX = 40;
	screenY = 60;
	listeners = new Map<string, Set<Listener>>();
	closed = false;
	location = { origin: 'https://app.example', pathname: '/', hostname: 'app.example', protocol: 'https:', href: 'https://app.example/', search: '' };
	name = '';
	opener: unknown = null;
	/** Who a postMessage to this window comes from. */
	peer: unknown = null;
	addEventListener(type: string, listener: Listener) { (this.listeners.get(type) ?? this.listeners.set(type, new Set()).get(type)!).add(listener); }
	removeEventListener(type: string, listener: Listener) { this.listeners.get(type)?.delete(listener); }
	fire(type: string, event: unknown) { this.listeners.get(type)?.forEach((listener) => listener(event)); }
	dispatchEvent(event: Event) { this.fire(event.type, event); return true; }
	postMessage(data: unknown, origin: string) { queueMicrotask(() => this.fire('message', { data, origin, source: this.peer })); }
	focus() {}
	close() { this.closed = true; }
}

let calls: string[] = [];
let answer: () => Response = () => new Response('{}', { status: 500 });
const globals = globalThis as unknown as Record<string, unknown>;
const win = new FakeWindow();
Object.assign(globals, { window: win, document: { visibilityState: 'visible', addEventListener() {}, documentElement: { dataset: {} } }, location: win.location, sessionStorage: new Storage(), localStorage: new Storage(), BroadcastChannel: undefined, console: { ...console, log() {} } });
globals.fetch = async (url: string) => { calls.push(String(url)); return answer(); };

const auth = await import('./authSession');
const refresh = await import('./api/authRefresh');
const { goToServerOnLoad, leavingFor, setConfiguredServerUrl } = await import('./serverUrl');
const { startPanelWindows, isWindowed, focusPanelWindow } = await import('./windowing/panelWindows');
const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

describe('the main window lends', () => {
	const popup = new FakeWindow();
	const replies: Array<Record<string, unknown>> = [];
	const docked: string[] = [];
	const notes: unknown[] = [];
	let stop = () => {};
	const say = async (message: Record<string, unknown>, origin = 'https://app.example') => {
		win.fire('message', { data: { 'wabi-window': message }, origin, source: popup });
		await settle();
	};
	beforeEach(async () => {
		setConfiguredServerUrl(SERVER, true);
		calls = [];
		replies.length = 0;
		docked.length = 0;
		notes.length = 0;
		popup.closed = false;
		popup.postMessage = (data: unknown) => { replies.push((data as Record<string, Record<string, unknown>>)['wabi-window']); };
		auth.setAuthToken(jwt('first', 900), SERVER);
		refresh.setRefreshToken('refresh-1', SERVER);
		stop = startPanelWindows((id) => docked.push(id), (note) => notes.push(note ?? 'all'));
		await settle();
	});
	afterEach(() => stop());

	test('its current access token, never the refresh token, and without spending one', async () => {
		await say({ type: 'token', id: 'detached-1', request: 1, server: SERVER, refused: '' });
		expect(replies).toEqual([{ type: 'token', request: 1, token: auth.getAuthToken(SERVER), ended: false, guest: false }]);
		expect(JSON.stringify(replies)).not.toContain('refresh-1');
		expect(calls).toEqual([]);
	});

	test('a renewed one when the window was refused the token this one holds, renewed once for two windows', async () => {
		answer = () => Response.json({ accessToken: jwt('second', 900), refreshToken: 'refresh-2' });
		const refused = auth.getAuthToken(SERVER)!.slice(-12);
		win.fire('message', { data: { 'wabi-window': { type: 'token', id: 'detached-1', request: 1, server: SERVER, refused } }, origin: 'https://app.example', source: popup });
		await say({ type: 'token', id: 'detached-2', request: 7, server: SERVER, refused });
		expect(calls).toEqual([`${SERVER}/api/auth/refresh`]);
		expect(replies.map((reply) => reply.request)).toEqual([1, 7]);
		expect(replies.every((reply) => String(reply.token).endsWith('second______'))).toBe(true);
	});

	test('nothing to another origin, and nothing for a server it is not signed in to', async () => {
		await say({ type: 'token', id: 'detached-1', request: 1, server: SERVER, refused: '' }, 'https://evil.example');
		expect(replies).toEqual([]);
		await say({ type: 'token', id: 'detached-1', request: 2, server: 'https://b.example', refused: '' });
		expect(replies).toEqual([{ type: 'token', request: 2, token: null, ended: true, guest: false }]);
	});

	test('a failed renewal is not the end of the session, a refused one is', async () => {
		const refused = auth.getAuthToken(SERVER)!.slice(-12);
		answer = () => new Response('{}', { status: 503 });
		await say({ type: 'token', id: 'detached-1', request: 1, server: SERVER, refused });
		expect(replies[0]).toMatchObject({ token: null, ended: false });
		answer = () => new Response('{}', { status: 401 });
		await say({ type: 'token', id: 'detached-1', request: 2, server: SERVER, refused });
		expect(replies[1]).toMatchObject({ token: null, ended: true });
	});

	// Regression: "Open full note" in the Scratchpad's own window did nothing, there is no notes page there.
	test('a note asked for in a window opens here, and nothing it did not name', async () => {
		await say({ type: 'hello', id: 'detached-1', panelId: 'scratchpad', server: SERVER });
		await say({ type: 'navigate', id: 'detached-1', detail: { view: 'notes', scopeId: 'a', noteId: 'n1' } });
		await say({ type: 'navigate', id: 'detached-1', detail: { view: 'notes', noteId: 7 } });
		await say({ type: 'navigate', id: 'detached-1', detail: { view: 'admin' } });
		expect(notes).toEqual([{ scopeId: 'a', noteId: 'n1' }, 'all']);
	});

	test('signing out ends the windows of that server only', async () => {
		await say({ type: 'hello', id: 'detached-1', panelId: 'notes', server: SERVER });
		auth.clearAuthSession('https://b.example');
		expect(replies).toEqual([]);
		auth.clearAuthSession(SERVER);
		expect(replies).toEqual([{ type: 'ended', server: SERVER }]);
	});

	// Regression: a window of server X stayed listed, and steered this window, while it showed server Y.
	test('a window of another server is told so, is not listed and opens nothing here', async () => {
		const seen: unknown[] = [];
		win.addEventListener('wabi:navigate', (event) => seen.push(event));
		await say({ type: 'hello', id: 'detached-1', panelId: 'users', server: 'https://b.example' });
		expect(isWindowed('users')).toBe(false);
		expect(replies).toEqual([{ type: 'elsewhere' }]);
		await say({ type: 'navigate', id: 'detached-1', detail: { view: 'chat', channelId: 'c1' } });
		await say({ type: 'navigate', id: 'detached-1', detail: { view: 'notes' } });
		expect([seen, notes]).toEqual([[], []]);
		await say({ type: 'hello', id: 'detached-1', panelId: 'users', server: SERVER });
		await say({ type: 'navigate', id: 'detached-1', detail: { view: 'chat', channelId: 'c1' } });
		expect(seen).toHaveLength(1);
	});

	test('going to another server tells the windows, but only once this page really goes', async () => {
		await say({ type: 'hello', id: 'detached-1', panelId: 'users', server: SERVER });
		goToServerOnLoad('https://b.example');
		expect([replies, isWindowed('users')]).toEqual([[], true]);
		win.fire('pagehide', {});
		expect(replies).toEqual([{ type: 'elsewhere' }]);
		expect(isWindowed('users')).toBe(false);
		win.fire('pageshow', { persisted: true });
		expect(get(leavingFor)).toBeNull();
	});

	test('a window left over from another account is ended instead of listed; one that has no token yet is listed', async () => {
		auth.setAuthToken(`h.${btoa(JSON.stringify({ sub: '7', exp: Math.floor(Date.now() / 1000) + 900 }))}.seven_______`, SERVER);
		await say({ type: 'hello', id: 'detached-1', panelId: 'users', server: SERVER, account: '8' });
		expect(isWindowed('users')).toBe(false);
		expect(replies).toEqual([{ type: 'ended', server: SERVER }]);
		await say({ type: 'hello', id: 'detached-2', panelId: 'notes', server: SERVER });
		await say({ type: 'hello', id: 'detached-3', panelId: 'users', server: SERVER, account: '7' });
		expect([isWindowed('notes'), isWindowed('users')]).toEqual([true, true]);
	});

	test('signing out forgets the windows, so their panels open here again', async () => {
		await say({ type: 'hello', id: 'detached-1', panelId: 'users', server: SERVER });
		auth.clearAuthSession(SERVER);
		expect(isWindowed('users')).toBe(false);
	});

	test('it knows which panels are out, takes one back, and notices a window that vanished', async () => {
		await say({ type: 'hello', id: 'detached-1', panelId: 'notes', server: SERVER });
		await say({ type: 'hello', id: 'detached-1', panelId: 'notes', server: SERVER });
		expect(isWindowed('notes')).toBe(true);
		expect(focusPanelWindow('notes')).toBe(true);
		await say({ type: 'dock', id: 'detached-1' });
		expect(docked).toEqual(['notes']);
		expect(isWindowed('notes')).toBe(false);
		await say({ type: 'hello', id: 'detached-2', panelId: 'users', server: SERVER });
		popup.closed = true;
		expect(focusPanelWindow('users')).toBe(false);
		expect(isWindowed('users')).toBe(false);
	});

	test('what is typed in a window it told to close comes here before that window goes', async () => {
		auth.setAuthToken(`h.${btoa(JSON.stringify({ sub: '7', exp: Math.floor(Date.now() / 1000) + 900 }))}.seven_______`, SERVER);
		const { composerDraftRealm, composerDrafts } = await import('./composerDraftState');
		const draft = { text: 'not sent yet', gifCaption: '', entities: [], files: [], spoiler: false, createAlbum: false, albumName: '', album: null, reply: null, editing: null };
		const typed = (realm = composerDraftRealm()) => ({ realm, filesLeft: 0, drafts: [{ kind: 'chat', channel: 'c1', surface: 'panel', draft }] });
		await say({ type: 'hello', id: 'detached-1', panelId: 'channel:c1', server: SERVER });
		await say({ type: 'drafts', id: 'detached-1', drafts: typed() }); // nobody asked it to close
		await say({ type: 'dock', id: 'detached-1' });
		await say({ type: 'drafts', id: 'detached-1', drafts: typed('another account') });
		await Bun.sleep(300);
		expect(replies).toEqual([{ type: 'close' }, { type: 'kept', why: 'other_account' }]);
		expect(composerDrafts.all()).toEqual([]);
		// Its button asks once more, and nothing is put beside the page a second time.
		await say({ type: 'dock', id: 'detached-1' });
		expect(replies.splice(0)).toHaveLength(3);
		await say({ type: 'drafts', id: 'detached-1', drafts: typed() });
		await Bun.sleep(50);
		expect(replies).toEqual([{ type: 'close', taken: true }]);
		expect(docked).toEqual(['channel:c1']);
		expect(composerDrafts.all()).toEqual([{ channel: 'c1', surface: 'panel', value: draft }]);
		composerDrafts.clear();
	});

	test('drafts in the forum and the wiki go with a sign-out of this server, not of another one', async () => {
		auth.setAuthToken(`h.${btoa(JSON.stringify({ sub: '7', exp: Math.floor(Date.now() / 1000) + 900 }))}.seven_______`, SERVER);
		const { forumDrafts } = await import('./forumDraftState');
		const { wikiDrafts } = await import('./wikiDraftState');
		forumDrafts.open('f1', () => true, 'panel').save({ title: 'Half a post' } as never);
		wikiDrafts.open('w1', () => true, 'panel').save({ newPageTitle: 'Half a page' } as never);
		auth.clearAuthSession('https://b.example');
		expect([forumDrafts.all().length, wikiDrafts.all().length]).toEqual([1, 1]);
		auth.clearAuthSession(SERVER);
		expect([forumDrafts.all().length, wikiDrafts.all().length]).toEqual([0, 0]);
	});

	test('a wiki page that would push another one out stays in its window, which hears why', async () => {
		auth.setAuthToken(`h.${btoa(JSON.stringify({ sub: '7', exp: Math.floor(Date.now() / 1000) + 900 }))}.seven_______`, SERVER);
		const { composerDraftRealm } = await import('./composerDraftState');
		const { wikiDrafts } = await import('./wikiDraftState');
		const page = (newPageTitle: string) => ({ selectedPageId: null, editMode: false, editTitle: '', editBody: '', editSavedTitle: '', editSavedBody: '', showNewPage: true, newPageTitle, newPageBody: '', newPageParentId: null });
		wikiDrafts.open('w1', () => true, 'panel').save(page('Mine') as never);
		await say({ type: 'hello', id: 'detached-1', panelId: 'wiki', server: SERVER });
		await say({ type: 'dock', id: 'detached-1' });
		await say({ type: 'drafts', id: 'detached-1', drafts: { realm: composerDraftRealm(), filesLeft: 0, drafts: [{ kind: 'wiki', channel: 'w1', surface: 'panel', draft: page('Theirs') }] } });
		await Bun.sleep(50);
		expect(replies).toEqual([{ type: 'close' }, { type: 'kept', why: 'busy' }]);
		expect(wikiDrafts.all()[0].value.newPageTitle).toBe('Mine');
		wikiDrafts.clear();
	});
});

// Last: once a window borrows, it borrows for good.
describe('a detached window borrows', () => {
	test('it drops any refresh token it was handed, never calls /refresh, and asks the main window', async () => {
		const main = new FakeWindow();
		const asked: Array<Record<string, unknown>> = [];
		let token: string | null = jwt('lent', 900);
		let ended = false;
		main.postMessage = (data: unknown) => {
			const message = (data as Record<string, Record<string, unknown>>)['wabi-window'];
			asked.push(message);
			if (message.type === 'token') queueMicrotask(() => win.fire('message', { data: { 'wabi-window': { type: 'token', request: message.request, token, ended, guest: false } }, origin: 'https://app.example', source: main }));
		};
		win.opener = main;
		win.name = 'detached-9';
		setConfiguredServerUrl(SERVER, true);
		// A pop-up starts with a copy of its opener's sessionStorage.
		auth.setAuthToken(null, SERVER);
		refresh.setRefreshToken('refresh-copied', SERVER);
		calls = [];

		const { startDetachedSession, detachedEnded } = await import('./detachedSession');
		await startDetachedSession(SERVER, 'notes');
		expect(asked[0]).toEqual({ type: 'hello', id: 'detached-9', panelId: 'notes', server: SERVER });
		expect(auth.getAuthToken(SERVER)).toBe(token);
		expect(refresh.getRefreshToken(SERVER)).toBeNull();
		expect(Object.keys(sessionStorage).some((key) => key.startsWith('wabi_refresh_token:'))).toBe(false);
		refresh.setRefreshToken('refresh-again', SERVER);
		expect(refresh.getRefreshToken(SERVER)).toBeNull();

		token = jwt('newer', 900);
		const [one, two] = await Promise.all([refresh.tryRefresh(SERVER), refresh.tryRefresh(SERVER)]);
		expect([one, two]).toEqual([true, true]);
		expect(asked.filter((message) => message.type === 'token')).toHaveLength(2);
		expect(auth.getAuthToken(SERVER)).toBe(token);

		// Told to close with something typed: that goes to the main window, which says close again.
		const { holdDrafts } = await import('./detachedSession');
		const typed = { realm: 'here', drafts: [], filesLeft: 0 };
		let closed = 0;
		const stopHolding = holdDrafts({ typed: () => typed, close: async () => { closed += 1; } });
		const told = async (message: Record<string, unknown>) => { win.fire('message', { data: { 'wabi-window': message }, origin: win.location.origin, source: main }); await settle(); };
		await told({ type: 'close' });
		expect([asked.at(-1), closed]).toEqual([{ type: 'drafts', id: 'detached-9', drafts: typed }, 0]);
		await told({ type: 'close', taken: true });
		expect(closed).toBe(1);
		stopHolding();

		token = null;
		expect(await refresh.tryRefresh(SERVER)).toBe(false);
		expect(auth.getAuthToken(SERVER)).toEndWith('newer_______');
		ended = true;
		expect(await refresh.tryRefresh(SERVER)).toBe(false);
		expect(auth.getAuthToken(SERVER)).toBeNull();
		let state: unknown;
		detachedEnded.subscribe((value) => (state = value))();
		expect(state).toBe('signed_out');
		expect(calls).toEqual([]);
	});
});
