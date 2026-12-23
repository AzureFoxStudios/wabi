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
	localStorage.setItem('wabi.serverUrl', SERVER);
	localStorage.setItem('wabi.serverUrlRemember', 'true');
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

describe('why a window stopped', () => {
	test('one opened for another server says so, also without a line to the main window, and asks for nothing', async () => {
		win.opener = null;
		refresh.setRefreshToken('refresh-copied', SERVER);
		lent = { token: jwt('7') };
		const session = await open('https://b.example');
		expect(get(session.detachedEnded)).toBe('other_server');
		expect(asks()).toBe(0);
		// The refresh token a pop-up is born with is still thrown away.
		expect(refresh.getRefreshToken(SERVER)).toBeNull();
	});
});
