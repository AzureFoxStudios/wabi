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

const { setAuthToken } = await import('../authSession');
const { setRefreshToken } = await import('./authRefresh');
const { adminResetUserPassword } = await import('./auth');

const jwt = (expSec: number) => `h.${btoa(JSON.stringify({ exp: expSec })).replace(/=+$/, '')}.s`;

beforeEach(() => {
	localStorage.clear(); sessionStorage.clear();
	setAuthToken('admin-access', 'https://app.example');
});

test('admin reset re-proves the acting admin password and sends the step-up token', async () => {
	const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
	stubFetch(async (input, init) => {
		calls.push({ url: String(input), init });
		return calls.length === 1 ? Response.json({ stepupToken: 'short-lived-proof' }) : Response.json({ success: true });
	});
	await adminResetUserPassword('admin-access', 7, 'member-new-pass', false, 'admin-own-pass');
	expect(calls.map((call) => call.url)).toEqual([
		'https://app.example/api/auth/stepup', 'https://app.example/api/admin/users/reset-password'
	]);
	expect(JSON.parse(String(calls[0].init?.body))).toEqual({ password: 'admin-own-pass' });
	expect(new Headers(calls[1].init?.headers).get('X-Stepup-Token')).toBe('short-lived-proof');
	expect(JSON.parse(String(calls[1].init?.body))).toEqual({ targetUserId: 7, newPassword: 'member-new-pass', temporary: false });
});

test('admin reset sends nothing without the acting admin password and stops when step-up is refused', async () => {
	const calls: string[] = [];
	stubFetch(async (input) => {
		calls.push(String(input));
		return Response.json({ error: 'Invalid password' }, { status: 401 });
	});
	await expect(adminResetUserPassword('admin-access', 7, 'member-new-pass', false, '')).rejects.toThrow('your own account password');
	expect(calls).toEqual([]);
	await expect(adminResetUserPassword('admin-access', 7, 'member-new-pass', false, 'wrong')).rejects.toThrow('Invalid password');
	expect(calls).toEqual(['https://app.example/api/auth/stepup']);
});

test('a refused step-up and a refused reset carry their status for the dialog', async () => {
	stubFetch(async () => Response.json({ error: 'invalid password' }, { status: 401 }));
	await expect(adminResetUserPassword('admin-access', 7, 'member-new-pass', false, 'wrong'))
		.rejects.toMatchObject({ status: 401, stage: 'stepup' });
	let calls = 0;
	stubFetch(async () => (++calls === 1
		? Response.json({ stepupToken: 'short-lived-proof' })
		: Response.json({ error: 'Only the server owner can reset another administrator\'s password' }, { status: 403 })));
	await expect(adminResetUserPassword('admin-access', 7, 'member-new-pass', false, 'admin-own-pass'))
		.rejects.toMatchObject({ status: 403 });
});

test('admin reset refreshes an expired access token before stepping up', async () => {
	const expired = jwt(Math.floor(Date.now() / 1000) - 60);
	const fresh = jwt(Math.floor(Date.now() / 1000) + 900);
	setAuthToken(expired, 'https://app.example');
	setRefreshToken('refresh-1', 'https://app.example');
	const calls: Array<{ url: string; auth: string | null }> = [];
	stubFetch(async (input, init) => {
		const url = String(input);
		const auth = new Headers(init?.headers).get('Authorization');
		calls.push({ url, auth });
		if (url.endsWith('/api/auth/refresh')) return Response.json({ accessToken: fresh, refreshToken: 'refresh-2' });
		if (url.endsWith('/api/auth/stepup')) {
			return auth === `Bearer ${fresh}`
				? Response.json({ stepupToken: 'proof' })
				: Response.json({ error: 'token expired' }, { status: 401 });
		}
		return Response.json({ success: true });
	});
	await adminResetUserPassword(expired, 7, 'member-new-pass', false, 'admin-own-pass');
	expect(calls.map((c) => c.url)).toEqual([
		'https://app.example/api/auth/refresh',
		'https://app.example/api/auth/stepup',
		'https://app.example/api/admin/users/reset-password'
	]);
	expect(calls[1].auth).toBe(`Bearer ${fresh}`);
	expect(calls[2].auth).toBe(`Bearer ${fresh}`);
});

test('a wrong own password with a fresh access token never triggers a refresh', async () => {
	const fresh = jwt(Math.floor(Date.now() / 1000) + 900);
	setAuthToken(fresh, 'https://app.example');
	setRefreshToken('refresh-1', 'https://app.example');
	const calls: string[] = [];
	stubFetch(async (input) => {
		calls.push(String(input));
		return Response.json({ error: 'Invalid password' }, { status: 401 });
	});
	await expect(adminResetUserPassword(fresh, 7, 'member-new-pass', false, 'wrong'))
		.rejects.toMatchObject({ status: 401, stage: 'stepup' });
	expect(calls).toEqual(['https://app.example/api/auth/stepup']);
});
