import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { get } from 'svelte/store';
import { connected } from '../socketConnectionState';
import type { Meeting } from './meeting';

const START = Date.now() + 5 * 3_600_000;
const SERVER = 'https://one.test';
let account: number | null = 1;
const clearers = new Set<(server: string) => void>();
const realAuth = { ...(await import('../authSession')) };
mock.module('../authSession', () => ({ ...realAuth,
	getAuthToken: () => 'key', getStoredDbUserId: () => account,
	onAuthSessionCleared: (fn: (server: string) => void) => { clearers.add(fn); return () => clearers.delete(fn); }
}));
const realServerUrl = { ...(await import('../serverUrl')) };
mock.module('../serverUrl', () => ({ ...realServerUrl, getServerUrl: () => SERVER }));
const { meetingBook, meetingsIn, onRefused, press, tell } = await import('./book');

const meeting = (more: Partial<Meeting> = {}): Meeting => ({
	meetingId: 'm', channelId: 'room', title: 'Boss fight', note: '', state: 'on', startsAtMillis: START, lengthMinutes: 60, voiceChannelId: null,
	askedUserIds: [], answers: [], movedFromMillis: null, createdByUserId: 2, createdAtMicros: 1, revision: 1, mayChange: false, ...more
});
type Reply = { status?: number; body: unknown } | 'offline';
let reply: (path: string, body: any) => Reply;
const sent: { path: string; body: any }[] = [];
const kept = new Map<string, string>();
const realFetch = globalThis.fetch;
const realStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
const settled = async () => { for (let turn = 0; turn < 20; turn++) await new Promise((done) => setTimeout(done, 0)); };
let stop = () => {};

beforeEach(() => {
	kept.clear();
	sent.length = 0;
	account = 1;
	Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => void kept.set(key, value), removeItem: (key: string) => void kept.delete(key) } });
	globalThis.fetch = (async (url: string, init?: RequestInit) => {
		const path = String(url).replace(`${SERVER}/api/meetings`, '');
		const body = init?.body ? JSON.parse(String(init.body)) : undefined;
		sent.push({ path, body });
		const answer = reply(path, body);
		if (answer === 'offline') throw new TypeError('no way there');
		return new Response(JSON.stringify(answer.body), { status: answer.status ?? 200 });
	}) as typeof fetch;
});
afterEach(() => {
	for (const clear of clearers) clear(SERVER);
	stop();
	connected.set(false);
	globalThis.fetch = realFetch;
	if (realStorage) Object.defineProperty(globalThis, 'localStorage', realStorage); else delete (globalThis as { localStorage?: unknown }).localStorage;
});
const open = async () => { stop = meetingBook.subscribe(() => {}); await settled(); };
const list = (...meetings: Meeting[]) => ({ body: { meetings, nowMillis: Date.now() } });
const mine = () => meetingsIn(get(meetingBook), 'room')[0]?.answers.find((answer) => answer.userId === 1)?.coming;

test('an answer without a signal shows at once, stays over a reload and goes out later', async () => {
	reply = () => list(meeting());
	connected.set(true);
	await open();
	expect(get(meetingBook).available).toBe(true);
	connected.set(false);
	reply = () => 'offline';
	press(meetingsIn(get(meetingBook), 'room')[0], 'yes', 5);
	expect(mine()).toBe('yes');
	await settled();
	expect(Object.keys(get(meetingBook).pressed)).toEqual(['m']);
	expect(JSON.parse([...kept.values()][0]).pressed.m.coming).toBe('yes');

	sent.length = 0;
	reply = (path, body) => path.endsWith('/answer') ? { body: meeting({ answers: [{ userId: 1, coming: body.coming, lateMinutes: body.lateMinutes, atMillis: 1 }] }) } : list(meeting({ answers: [{ userId: 1, coming: 'yes', lateMinutes: 5, atMillis: 1 }] }));
	connected.set(true);
	await settled();
	expect(sent.find((one) => one.path === '/room/m/answer')?.body).toMatchObject({ coming: 'yes', lateMinutes: 5, forStartMillis: START });
	expect(get(meetingBook).pressed).toEqual({});
	expect(mine()).toBe('yes');
});

test('an answer the server will never take goes away, and it is said', async () => {
	reply = () => list(meeting());
	connected.set(true);
	await open();
	const said: number[] = [];
	const quiet = onRefused((_, error) => said.push(error.status));
	reply = (path) => path.endsWith('/answer') ? { status: 409, body: { error: 'moved' } } : list(meeting({ startsAtMillis: START + 1000 }));
	press(meetingsIn(get(meetingBook), 'room')[0], 'yes');
	await settled();
	expect(said).toEqual([409]);
	expect(get(meetingBook).pressed).toEqual({});
	expect(mine()).toBeUndefined();
	quiet();
});

test('news is told once, also after a reload', async () => {
	reply = () => list(meeting({ askedUserIds: [1] }));
	connected.set(true);
	await open();
	const [news] = get(meetingBook).news;
	expect(news.kind).toBe('asked');
	expect(tell(news)).toBe(true);
	expect(tell(news)).toBe(false);
	connected.set(false);
	connected.set(true);
	await settled();
	expect(get(meetingBook).news).toEqual([]);
});

test('an older server has no meetings', async () => {
	reply = () => ({ status: 404, body: {} });
	connected.set(true);
	await open();
	expect(get(meetingBook).available).toBe(false);
	expect(get(meetingBook).meetings).toEqual([]);
});

test('signing out leaves nothing behind, and the next account sees nothing of it', async () => {
	reply = () => list(meeting());
	connected.set(true);
	await open();
	expect(kept.size).toBe(1);
	for (const clear of clearers) clear(SERVER);
	expect(kept.size).toBe(0);
	expect(get(meetingBook).meetings).toEqual([]);
	account = 7;
	reply = () => list();
	connected.set(false);
	connected.set(true);
	await settled();
	expect(get(meetingBook).me).toBe(7);
	expect(get(meetingBook).meetings).toEqual([]);
});
