import { beforeEach, describe, expect, mock, test } from 'bun:test';

mock.module('$app/environment', () => ({ browser: true, dev: false, building: false }));
function memoryStorage(): Storage {
	const values = new Map<string, string>();
	return { get length() { return values.size; }, clear() { values.clear(); },
		getItem(key) { return values.get(key) ?? null; }, key(i) { return [...values.keys()][i] ?? null; },
		removeItem(key) { values.delete(key); }, setItem(key, value) { values.set(key, value); } };
}
Object.defineProperty(globalThis, 'localStorage', { value: memoryStorage(), configurable: true });
Object.defineProperty(globalThis, 'sessionStorage', { value: memoryStorage(), configurable: true });
const page: { location: object; __WABI_SERVER_BRAND__?: object | null } = { location: { origin: 'http://192.168.1.23:3001', hostname: '192.168.1.23', protocol: 'http:', port: '3001' } };
Object.defineProperty(globalThis, 'window', { value: page, configurable: true });
Object.defineProperty(globalThis, 'document', { value: {}, configurable: true });
const { checkCommunityForJoin, faceOnThisPage, firstRoom, leadToRoom, skipWelcome, welcomeIsEmpty } = await import('./community');
const { PlainProblem } = await import('./plainProblem');
const { setAuthToken } = await import('../authSession');
const { consumePendingChannelNavigation } = await import('../pendingServerNavigation');

const server = 'http://192.168.1.23:3001';
beforeEach(() => { localStorage.clear(); sessionStorage.clear(); });

describe('joining requires an existing community without starting a server', () => {
	const told = (asked: Promise<unknown>) => asked.then(() => 'nothing', (cause) => cause instanceof PlainProblem ? cause.text : String(cause));
	test('checks exact intended server with no ambient account credentials or redirects', async () => {
		const calls: unknown[] = [];
		const request = async (url: string, options: RequestInit) => { calls.push([url, options.credentials, options.redirect]); return Response.json({ setupRequired: false }); };
		await checkCommunityForJoin('https://community.example', request);
		expect(calls).toEqual([['https://community.example/api/setup/status', 'omit', 'error']]);
	});
	test('rejects unowned, unreachable or non-Wabi targets before changing server', async () => {
		for (const [response, text] of [
			[Response.json({ setupRequired: true }), 'join_page.problem_not_ready'], [Response.json({}), 'join_page.problem_not_wabi'],
			[new Response('<html>'), 'join_page.problem_not_wabi'], [new Response('offline', { status: 503 }), 'join_page.problem_unreachable'],
			[new Response('blocked', { status: 403 }), 'join_page.problem_blocked']
		] as const) expect(await told(checkCommunityForJoin('https://community.example', async () => response))).toBe(text);
	});
	test('a computer at home that is off is explained as that', async () => {
		const gone = async () => { throw new TypeError('Failed to fetch'); };
		expect(await told(checkCommunityForJoin(server, gone))).toBe('join_page.problem_unreachable_home');
		expect(await told(checkCommunityForJoin('https://community.example', gone))).toBe('join_page.problem_unreachable');
	});
});

test('the name and the picture come from the page the server sent, never from another server’s', () => {
	page.__WABI_SERVER_BRAND__ = { brandName: ' Kitchen table ', logoUrl: '/uploads/cat.webp' };
	expect(faceOnThisPage(server)).toEqual({ name: 'Kitchen table', picture: `${server}/uploads/cat.webp` });
	expect(faceOnThisPage('http://192.168.1.99:3001')).toBeNull();
	page.__WABI_SERVER_BRAND__ = { brandName: 'Wabi', logoUrl: '/wabi-logo-small.webp' }; // nobody chose any
	expect(faceOnThisPage(server)).toEqual({ name: '', picture: '' });
	page.__WABI_SERVER_BRAND__ = null;
	expect(faceOnThisPage(server)).toBeNull();
});

const rooms = [
	{ id: 'voice', name: 'general', channel_type: 'voice', position: 0 }, { id: 'news', name: 'news', channel_type: 'text', position: 1 },
	{ id: 'talk', name: 'general', channel_type: 'text', position: 2 }, { id: 'cats', name: 'cats', channel_type: 'text', position: 3 }
];
test('the room to go into: the one the owner named, else general, else the first', () => {
	expect(firstRoom(rooms, 'cats')).toBe('cats');
	expect(firstRoom(rooms, 'deleted')).toBe('talk');
	expect(firstRoom(rooms.filter(({ id }) => id !== 'talk'))).toBe('news');
	expect(firstRoom([rooms[0]])).toBeNull();
});

test('the Welcome page counts as empty only when it has nothing to say or to ask', () => {
	const nothing = { roles: [], rooms: [], waitingForRole: false };
	expect(welcomeIsEmpty(nothing, { rules: { text: ' ' } }, { deskWelcomeText: null, deskPosterBlocks: [] })).toBe(true);
	expect(welcomeIsEmpty(nothing, { rules: null }, {})).toBe(true);
	expect(welcomeIsEmpty({ ...nothing, waitingForRole: true }, {}, {})).toBe(false);
	expect(welcomeIsEmpty({ ...nothing, roles: [{}] }, {}, {})).toBe(false);
	expect(welcomeIsEmpty(nothing, { rules: { text: 'Be kind.' } }, {})).toBe(false);
	expect(welcomeIsEmpty(nothing, {}, { deskWelcomeText: 'Hello!' })).toBe(false);
	expect(welcomeIsEmpty(nothing, {}, { deskPosterBlocks: [{}] })).toBe(false);
	expect(welcomeIsEmpty(nothing, {}, { bannerUrl: '/uploads/banner.webp' })).toBe(false);
});

describe('past the Welcome page', () => {
	async function join(answers: Record<string, unknown>, evenIfFull = false) {
		setAuthToken('access', server);
		const done: string[] = [];
		const previousFetch = globalThis.fetch;
		globalThis.fetch = (async (url: string, options: RequestInit) => {
			const path = url.replace(`${server}/api/`, '');
			if (options.method === 'POST') { done.push(path); return Response.json({ ok: true }); }
			expect((options.headers as Record<string, string>).Authorization).toBe('Bearer access');
			return path in answers ? Response.json(answers[path]) : new Response('no', { status: 500 });
		}) as unknown as typeof fetch;
		try { await skipWelcome(server, evenIfFull).catch(() => done.push('failed')); } finally { globalThis.fetch = previousFetch; }
		return { done, room: consumePendingChannelNavigation(server) };
	}
	const empty = { 'server-center/reception': { roles: [], rooms: [], waitingForRole: false }, 'server-center/rules': { rules: { text: '' } }, 'public/frontend-app-metadata': {}, channels: { channels: rooms } };
	const full = { ...empty, 'public/frontend-app-metadata': { deskWelcomeText: 'Hello!', deskStartingRoomId: 'cats' } };

	test('an empty one is left out, and the room opens', async () => {
		expect(await join(empty)).toEqual({ done: ['server-center/reception/complete'], room: 'talk' });
	});
	test('one that says something comes first, unless the person does not want to hear it', async () => {
		expect(await join(full)).toEqual({ done: [], room: null });
		expect(await join(full, true)).toEqual({ done: ['server-center/reception/complete'], room: 'cats' });
	});
	test('nobody is let past while they wait to be given a role, nor when something could not be asked', async () => {
		const waiting = { ...full, 'server-center/reception': { roles: [], rooms: [], waitingForRole: true } };
		expect(await join(waiting, true)).toEqual({ done: [], room: null });
		expect(await join({ ...empty, 'server-center/rules': undefined })).toEqual({ done: ['failed'], room: null });
	});
});

test('the owner of a new place is led to the room they named, and without one nowhere special', async () => {
	setAuthToken('access', server);
	const previousFetch = globalThis.fetch;
	const lead = async (page: object, channels: unknown[]) => {
		globalThis.fetch = (async (url: string) => Response.json(url.endsWith('/channels') ? { channels } : page)) as unknown as typeof fetch;
		await leadToRoom(server);
		return consumePendingChannelNavigation(server);
	};
	try {
		expect(await lead({}, rooms)).toBe('talk');
		expect(await lead({ deskStartingRoomId: 'cats' }, rooms)).toBe('cats');
		expect(await lead({}, [])).toBeNull();
	} finally { globalThis.fetch = previousFetch; }
});
