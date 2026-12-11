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
const { getAuthToken, setAuthToken } = await import('../authSession');
const { getRefreshToken, setRefreshToken } = await import('./authRefresh');
const { changePassword } = await import('./auth');

beforeEach(() => {
	localStorage.clear(); sessionStorage.clear();
	setAuthToken('A1', BASE);
	setRefreshToken('R1', BASE);
});

test('the device that changed the password stores the new pair the server returns', async () => {
	const calls: Array<{ url: string; auth: string | null }> = [];
	stubFetch(async (input, init) => {
		calls.push({ url: String(input), auth: new Headers(init?.headers).get('Authorization') });
		return Response.json({ success: true, accessToken: 'A2', refreshToken: 'R2' });
	});
	await changePassword('A1', 'old-password', 'new-password');
	expect(calls[0]).toEqual({ url: `${BASE}/api/auth/change-password`, auth: 'Bearer A1' });
	expect(getAuthToken(BASE)).toBe('A2');
	expect(getRefreshToken(BASE)).toBe('R2');
});

test('an answer without a pair (older server) leaves the stored tokens as they were', async () => {
	stubFetch(async () => Response.json({ success: true }));
	await changePassword('A1', 'old-password', 'new-password');
	expect(getAuthToken(BASE)).toBe('A1');
	expect(getRefreshToken(BASE)).toBe('R1');
});

test('the pair is not stored when the session changed while the request was in flight', async () => {
	stubFetch(async (input) => {
		if (String(input).endsWith('/api/auth/change-password')) {
			// Another sign-in or refresh in this tab replaced the access token.
			setAuthToken('B1', BASE);
			setRefreshToken('S1', BASE);
		}
		return Response.json({ success: true, accessToken: 'A2', refreshToken: 'R2' });
	});
	// The request layer may itself report the changed session; either way the
	// pair meant for the replaced session is not stored over the new one.
	await changePassword('A1', 'old-password', 'new-password').catch(() => undefined);
	expect(getAuthToken(BASE)).toBe('B1');
	expect(getRefreshToken(BASE)).toBe('S1');
});
