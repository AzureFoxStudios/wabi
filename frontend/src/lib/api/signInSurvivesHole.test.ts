import { beforeEach, expect, mock, test } from 'bun:test';

mock.module('$app/environment', () => ({ browser: true, dev: false, building: false }));

function memoryStorage(): Storage {
	const values = new Map<string, string>();
	return {
		get length() { return values.size; }, clear() { values.clear(); },
		getItem(key: string) { return values.get(key) ?? null; },
		key(index: number) { return [...values.keys()][index] ?? null; },
		removeItem(key: string) { values.delete(key); },
		setItem(key: string, value: string) { values.set(key, value); }
	};
}

function stubFetch(handler: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>): void {
	globalThis.fetch = Object.assign(handler, { preconnect: () => {} });
}

Object.defineProperty(globalThis, 'localStorage', { value: memoryStorage(), configurable: true });
Object.defineProperty(globalThis, 'sessionStorage', { value: memoryStorage(), configurable: true });
Object.defineProperty(globalThis, 'window', {
	value: { location: { origin: 'https://app.example', hostname: 'app.example', port: '', protocol: 'https:' } },
	configurable: true
});
Object.defineProperty(globalThis, 'document', { value: {}, configurable: true });

const BASE = 'https://app.example';
/** Shaped like a real one: a request is only sent again for the same person. */
const key = (name: string) => `${name}.${btoa(JSON.stringify({ sub: '7' }))}.x`;
const A1 = key('A1'), A2 = key('A2');
const { getAuthToken, setAuthToken, setStoredDbUserId } = await import('../authSession');
const { getRefreshToken, setRefreshToken, signInIsOver } = await import('./authRefresh');
const { getUserSettings, login, saveUserSettings } = await import('./auth');
const { noAnswer } = await import('../signingIn');
const { fetchThemePreferences, saveThemePreferences } = await import('../theme/themeApi');
const { authStore } = await import('../authStore');

const refused = () => Response.json({ error: 'expired' }, { status: 401 });
const requests: Array<[string, () => Promise<unknown>]> = [
	['reading the colours', () => fetchThemePreferences()],
	['saving the colours', () => saveThemePreferences({ theme_id: 'dark' })],
	['reading the settings', () => getUserSettings(getAuthToken(BASE))],
	['saving the settings', () => saveUserSettings(getAuthToken(BASE), {})]
];
let ended = 0;
authStore.subscribe((state) => { if (state.error?.type === 'session_expired') ended++; });

beforeEach(() => {
	localStorage.clear(); sessionStorage.clear();
	setAuthToken(A1, BASE);
	setRefreshToken('R1', BASE);
	setStoredDbUserId(7, BASE);
	authStore.clearAuthError();
	ended = 0;
});

for (const [what, ask] of requests) {
	test(`${what} with a key that ran out renews the sign-in and asks again`, async () => {
		const seen: string[] = [];
		stubFetch(async (input, init) => {
			if (String(input).endsWith('/api/auth/refresh')) return Response.json({ accessToken: A2, refreshToken: 'R2' });
			seen.push(new Headers(init?.headers).get('Authorization') ?? '');
			return seen.length === 1 ? refused() : Response.json({ theme_id: 'dark' });
		});
		await ask();
		expect(seen).toEqual([`Bearer ${A1}`, `Bearer ${A2}`]);
		expect(ended).toBe(0);
		expect(getRefreshToken(BASE)).toBe('R2');
	});

	test(`${what} while the renewal is lost on the line leaves the sign-in alone`, async () => {
		stubFetch(async (input) => {
			if (String(input).endsWith('/api/auth/refresh')) throw new TypeError('Failed to fetch');
			return refused();
		});
		await ask().catch(() => {});
		expect(ended).toBe(0);
		expect(signInIsOver(BASE)).toBe(false);
		expect(getRefreshToken(BASE)).toBe('R1');
	});

	test(`${what} after the server refused the renewal asks to sign in`, async () => {
		stubFetch(async () => refused());
		await ask().catch(() => {});
		expect(ended).toBeGreaterThan(0);
		expect(signInIsOver(BASE)).toBe(true);
	});
}

test('a renewal waits longer than a hole of 15 seconds, because its answer still comes', async () => {
	const real = globalThis.setTimeout, waits: number[] = [];
	globalThis.setTimeout = ((run: () => void, ms?: number) => { waits.push(ms ?? 0); return real(run, ms); }) as typeof setTimeout;
	try {
		stubFetch(async () => Response.json({ accessToken: A2, refreshToken: 'R2' }));
		const { tryRefresh } = await import('./authRefresh');
		expect(await tryRefresh(BASE)).toBe(true);
	} finally { globalThis.setTimeout = real; }
	expect(Math.max(...waits)).toBeGreaterThanOrEqual(45_000);
});

test('an answer to a sign-in that breaks off counts as none, a wrong one does not', async () => {
	const say = new TextEncoder().encode('{"accessToken":');
	const sent = (end: (body: ReadableStreamDefaultController) => void) => stubFetch(async () =>
		new Response(new ReadableStream({ start(body) { body.enqueue(say); }, pull: end }), { headers: { 'Content-Type': 'application/json' } }));
	sent((body) => body.error(new TypeError('network error')));
	expect(noAnswer(await login('nora', 'made-up words').catch((error) => error))).toBe(true);
	sent((body) => body.close());
	expect(noAnswer(await login('nora', 'made-up words').catch((error) => error))).toBe(false);
});
