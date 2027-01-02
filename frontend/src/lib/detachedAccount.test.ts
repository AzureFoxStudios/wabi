// GOOD TEST. Caught: after a change of account, an open window took over the next account's
//   sign-in. Fixed in b9e3d2b61.
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { get } from 'svelte/store';

// A window opened from the main one belongs to the account it started with, for as long as it is open.
mock.module('$app/environment', () => ({ browser: true, building: false, dev: false }));

const SERVER = 'https://a.example';
let serial = 0;
const jwt = (sub: string | null, signIn = 's1') =>
	`h.${btoa(JSON.stringify({ ...(sub === null ? {} : { sub }), jti: `${signIn}.${++serial}`, exp: Math.floor(Date.now() / 1000) + 900 }))}.${String(serial).padStart(12, 'x')}`;

class Storage {
	private items = new Map<string, string>();
	getItem = (key: string) => this.items.get(key) ?? null;
	setItem = (key: string, value: string) => { (this as Record<string, unknown>)[key] = value; this.items.set(key, value); };
	removeItem = (key: string) => { delete (this as Record<string, unknown>)[key]; this.items.delete(key); };
	clear = () => { for (const key of [...this.items.keys()]) this.removeItem(key); };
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
	location = { origin: 'https://app.example', pathname: '/detached', hostname: 'app.example', protocol: 'https:', href: 'https://app.example/detached', search: '' };
	name = 'detached-9';
	opener: unknown = null;
	addEventListener(type: string, listener: Listener) { (this.listeners.get(type) ?? this.listeners.set(type, new Set()).get(type)!).add(listener); }
	removeEventListener(type: string, listener: Listener) { this.listeners.get(type)?.delete(listener); }
	fire(type: string, event: unknown) { this.listeners.get(type)?.forEach((listener) => listener(event)); }
	dispatchEvent(event: Event) { this.fire(event.type, event); return true; }
	postMessage(_data: unknown, _origin?: string) {}
}

const globals = globalThis as unknown as Record<string, unknown>;
const win = new FakeWindow();
Object.assign(globals, { window: win, document: { visibilityState: 'visible', addEventListener() {}, documentElement: { dataset: {} } }, location: win.location, sessionStorage: new Storage(), localStorage: new Storage(), BroadcastChannel: undefined, console: { ...console, log() {} } });
globals.fetch = async () => { throw new Error('a borrowing window never asks the server for a session'); };

const auth = await import('./authSession');
const refresh = await import('./api/authRefresh');
const { setConfiguredServerUrl } = await import('./serverUrl');

let asked: Array<Record<string, unknown>> = [];
let lent: { token: string | null; ended?: boolean; guest?: boolean };
let copy = 0;
/** A new window: this module keeps its state for the life of a page. */
const open = async (server = SERVER) => {
	const session = (await import(`./detachedSession?window=${++copy}`)) as typeof import('./detachedSession');
	await session.startDetachedSession(server, 'users');
	return session;
};
const asks = () => asked.filter((message) => message.type === 'token').length;

beforeEach(() => {
	asked = [];
	win.listeners.clear();
	(sessionStorage as unknown as Storage).clear();
	(localStorage as unknown as Storage).clear();
	setConfiguredServerUrl(SERVER, true);
	const main = new FakeWindow();
	main.postMessage = (data: unknown) => {
		const message = (data as Record<string, Record<string, unknown>>)['wabi-window'];
		asked.push(message);
		if (message.type !== 'token') return;
		const answer = { type: 'token', request: message.request, token: lent.token, ended: lent.ended ?? false, guest: lent.guest ?? false };
		queueMicrotask(() => win.fire('message', { data: { 'wabi-window': answer }, origin: 'https://app.example', source: main }));
	};
	win.opener = main;
});
afterEach(() => auth.setAuthToken(null, SERVER));

describe('a window keeps the account it started with', () => {
	test('a renewed token of the same account is taken', async () => {
		lent = { token: jwt('7') };
		const session = await open();
		lent = { token: jwt('7') };
		expect(await refresh.tryRefresh(SERVER)).toBe(true);
		expect(auth.getAuthToken(SERVER)).toBe(lent.token);
		expect(get(session.detachedEnded)).toBeNull();
	});

	// Regression: sign out on a page without panels (/host), sign in as somebody else, and the old window took the new account's token.
	for (const [who, other] of [['another account', '8'], ['a token that names nobody', null]] as const) {
		test(`${who} is refused, never stored, and ends the window`, async () => {
			lent = { token: jwt('7') };
			const session = await open();
			const stored: string[] = [];
			const put = sessionStorage.setItem;
			(sessionStorage as unknown as Storage).setItem = (key, value) => { stored.push(value); put(key, value); };
			lent = { token: jwt(other) };
			expect(await refresh.tryRefresh(SERVER)).toBe(false);
			(sessionStorage as unknown as Storage).setItem = put;
			expect(stored).not.toContain(lent.token!);
			expect(auth.getAuthToken(SERVER)).toBeNull();
			expect(get(session.detachedEnded)).toBe('signed_out');
			expect(asked.at(-1)).toEqual({ type: 'bye', id: 'detached-9' });

			// Stopped is stopped: a request that comes back late does not start it again.
			const before = asks();
			expect(await refresh.tryRefresh(SERVER)).toBe(false);
			expect(asks()).toBe(before);
			expect(auth.getAuthToken(SERVER)).toBeNull();
		});
	}

	test('a pop-up counts from the token it was opened with, not from the first one it is lent', async () => {
		auth.setAuthToken(jwt('7'), SERVER);
		lent = { token: jwt('8') };
		const session = await open();
		expect(asks()).toBe(0);
		expect(await refresh.tryRefresh(SERVER)).toBe(false);
		expect(auth.getAuthToken(SERVER)).toBeNull();
		expect(get(session.detachedEnded)).toBe('signed_out');
	});
});

describe('a sign-out in another window', () => {
	const load = async () => {
		mock.module('./socket', () => ({ currentUser: { subscribe: (run: (value: null) => void) => { run(null); return () => {}; } } }));
		await import('./notes/scope');
	};
	const notice = (signIn: string) => win.fire('storage', { key: 'wabi:notes:session-retired:v1', newValue: JSON.stringify({ endpoint: SERVER, nonce: `n${++serial}`, signIn }) });

	test('ends the window that borrows the same sign-in, and not one of another sign-in', async () => {
		lent = { token: jwt('7', 'mine') };
		const session = await open();
		await load();
		notice('somebody-else');
		expect(get(session.detachedEnded)).toBeNull();
		expect(auth.getAuthToken(SERVER)).toBe(lent.token);
		notice('mine');
		expect(auth.getAuthToken(SERVER)).toBeNull();
		expect(get(session.detachedEnded)).toBe('signed_out');
	});
});

describe('how a window starts, and what is over when it stops', () => {
	const OTHER = 'https://b.example';
	const copied = (server: string) => sessionStorage.getItem(`wabi_refresh_token:${encodeURIComponent(server)}`);
	/** Written as the opener left it: a window that borrows (the tests above) no longer takes one. */
	const born = (server: string, token: string) => sessionStorage.setItem(`wabi_refresh_token:${encodeURIComponent(server)}`, token);
	const said = (type: string) => asked.filter((message) => message.type === type);
	/** The main window came back from a reload and asks who is there. */
	class Channel {
		static all: Channel[] = [];
		onmessage: (() => void) | null = null;
		constructor() { Channel.all.push(this); }
		postMessage() {}
		close() {}
	}
	const rollCall = () => Channel.all.forEach((channel) => channel.onmessage?.());
	beforeEach(() => { Channel.all = []; globals.BroadcastChannel = Channel; });
	afterEach(() => { globals.BroadcastChannel = undefined; });
	const remember = () => {
		localStorage.setItem(`wabi_persisted_auth_token:${encodeURIComponent(SERVER)}`, jwt('7'));
		localStorage.setItem(`wabi_persisted_refresh_token:${encodeURIComponent(SERVER)}`, 'refresh-kept');
	};

	test('opened for another server, it says so, says no hello, asks for nothing and drops every copied refresh token', async () => {
		born(SERVER, 'refresh-copied');
		born(OTHER, 'refresh-copied-too');
		lent = { token: jwt('7') };
		const session = await open(OTHER);
		expect(get(session.detachedEnded)).toBe('other_server');
		expect(asks()).toBe(0);
		expect(said('hello')).toHaveLength(0);
		expect([copied(SERVER), copied(OTHER)]).toEqual([null, null]);
	});

	// Regression: /detached typed into the app's own tab threw away that tab's refresh tokens.
	test.each([[SERVER, 'unreachable'], [OTHER, 'other_server']] as const)('with no main window it stops (%s) and touches nothing that is stored', async (server, why) => {
		win.opener = null;
		born(SERVER, 'refresh-of-this-tab');
		born(OTHER, 'refresh-of-this-tab-too');
		const session = await open(server);
		expect(get(session.detachedEnded)).toBe(why);
		expect([copied(SERVER), copied(OTHER)]).toEqual(['refresh-of-this-tab', 'refresh-of-this-tab-too']);
	});

	// Regression: it kept the copy of another server's token and renewed with it, which ends that sign-in.
	test('a remembered sign-in keeps its own token and drops the copy of any other server', async () => {
		remember();
		born(SERVER, 'refresh-kept');
		born(OTHER, 'refresh-of-another');
		const session = await open();
		expect(get(session.detachedEnded)).toBeNull();
		expect(asks()).toBe(0);
		expect([copied(SERVER), copied(OTHER)]).toEqual(['refresh-kept', null]);
		expect(said('hello')).toHaveLength(1);
	});

	// Regression: a stopped window answered the roll call, so its panel could not be opened in the main window any more.
	test('a stopped window says goodbye once and never answers the roll call again', async () => {
		lent = { token: jwt('7') };
		const session = await open();
		rollCall();
		expect(said('hello')).toHaveLength(2);
		expect(said('hello').at(-1)).toMatchObject({ account: '7', panelId: 'users', server: SERVER });
		win.fire('message', { data: { 'wabi-window': { type: 'ended', server: SERVER } }, origin: 'https://app.example', source: win.opener });
		expect(get(session.detachedEnded)).toBe('signed_out');
		rollCall();
		expect(said('hello')).toHaveLength(2);
		expect(said('bye')).toHaveLength(1);
	});

	test('a remembered window that stopped renews nothing any more, for any server', async () => {
		remember();
		const session = await open();
		win.fire('message', { data: { 'wabi-window': { type: 'elsewhere' } }, origin: 'https://app.example', source: win.opener });
		expect(get(session.detachedEnded)).toBe('other_server');
		expect(said('bye')).toHaveLength(1);
		expect(refresh.getRefreshToken(SERVER)).toBeNull();
		expect(await refresh.tryRefresh(SERVER)).toBe(false);
		expect(localStorage.getItem(`wabi_persisted_refresh_token:${encodeURIComponent(SERVER)}`)).toBe('refresh-kept');
	});
});
