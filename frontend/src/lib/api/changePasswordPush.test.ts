import { beforeEach, expect, mock, test } from 'bun:test';

// Owner decision 12: changing your own password signs out your other
// sessions, and push follows the session a device registered with. The
// device that made the change re-registers with its still-valid session so it
// keeps getting notifications.
mock.module('$app/environment', () => ({ browser: true, dev: false, building: false }));
const autoSubscribePush = mock(async () => {});
mock.module('../pwa/pushClient', () => ({ autoSubscribePush }));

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

const { changePassword } = await import('./auth');

async function settle(): Promise<void> {
	for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0));
}

beforeEach(() => {
	autoSubscribePush.mockClear();
});

test('a successful password change re-registers this device for push', async () => {
	stubFetch(async () => Response.json({ success: true }));
	await changePassword('member-access', 'old-password', 'new-password');
	await settle();
	expect(autoSubscribePush).toHaveBeenCalledTimes(1);
});

test('a refused password change does not touch push', async () => {
	stubFetch(async () => Response.json({ error: 'Current password is incorrect' }, { status: 401 }));
	await expect(changePassword('member-access', 'wrong', 'new-password')).rejects.toThrow('Current password is incorrect');
	await settle();
	expect(autoSubscribePush).not.toHaveBeenCalled();
});
