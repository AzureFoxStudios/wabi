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

function jwt(sub: string, exp: number, tag: string): string {
	const part = (value: object) => btoa(JSON.stringify(value)).replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
	return `${part({ alg: 'HS256' })}.${part({ sub, exp })}.${tag}`;
}

test('a same-account refresh during the request keeps the newer session instead of the pair', async () => {
	const later = Math.floor(Date.now() / 1000) + 900;
	const a1 = jwt('7', later, 'a1');
	const b1 = jwt('7', later, 'b1');
	setAuthToken(a1, BASE);
	stubFetch(async (input) => {
		if (String(input).endsWith('/api/auth/change-password')) {
			// Another refresh in this tab replaced the access token of the same account.
			setAuthToken(b1, BASE);
			setRefreshToken('S1', BASE);
		}
		return Response.json({ success: true, accessToken: 'A2', refreshToken: 'R2' });
	});
	await changePassword(a1, 'old-password', 'new-password');
	expect(getAuthToken(BASE)).toBe(b1);
	expect(getRefreshToken(BASE)).toBe('S1');
});

test('a token of another session swapped in during the request is reported and kept', async () => {
	stubFetch(async (input) => {
		if (String(input).endsWith('/api/auth/change-password')) {
			setAuthToken('B1', BASE);
			setRefreshToken('S1', BASE);
		}
		return Response.json({ success: true, accessToken: 'A2', refreshToken: 'R2' });
	});
	await expect(changePassword('A1', 'old-password', 'new-password')).rejects.toThrow();
	expect(getAuthToken(BASE)).toBe('B1');
	expect(getRefreshToken(BASE)).toBe('S1');
});

test('an expired access token is renewed first and the new pair is still stored', async () => {
	const expired = jwt('7', Math.floor(Date.now() / 1000) - 60, 'old');
	const renewed = jwt('7', Math.floor(Date.now() / 1000) + 900, 'new');
	setAuthToken(expired, BASE);
	const sent: Array<{ url: string; auth: string | null }> = [];
	stubFetch(async (input, init) => {
		const url = String(input);
		const auth = new Headers(init?.headers).get('Authorization');
		sent.push({ url, auth });
		if (url.endsWith('/api/auth/refresh')) {
			return Response.json({ accessToken: renewed, refreshToken: 'R1b' });
		}
		if (auth !== `Bearer ${renewed}`) {
			return Response.json({ error: 'Token expired' }, { status: 401 });
		}
		return Response.json({ success: true, accessToken: 'A2', refreshToken: 'R2' });
	});
	await changePassword(expired, 'old-password', 'new-password');
	expect(sent.some((call) => call.url.endsWith('/api/auth/refresh'))).toBe(true);
	expect(getAuthToken(BASE)).toBe('A2');
	expect(getRefreshToken(BASE)).toBe('R2');
});

test('a wrong current password is sent once, so one mistake is counted once', async () => {
	const later = Math.floor(Date.now() / 1000) + 900;
	const token = jwt('7', later, 'a1');
	setAuthToken(token, BASE);
	const sent: string[] = [];
	stubFetch(async (input) => {
		sent.push(new URL(String(input)).pathname);
		if (String(input).endsWith('/api/auth/refresh')) return Response.json({ accessToken: jwt('7', later, 'b1'), refreshToken: 'R2' });
		return Response.json({ error: 'Current password is incorrect' }, { status: 401 });
	});
	await expect(changePassword(token, 'mistyped', 'new-password')).rejects.toThrow('Current password is incorrect');
	expect(sent).toEqual(['/api/auth/change-password']);
	expect(getAuthToken(BASE)).toBe(token);
});
