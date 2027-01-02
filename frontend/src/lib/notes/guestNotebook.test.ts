import { afterEach, expect, mock, test } from 'bun:test';

mock.module('$app/environment', () => ({ browser: false, dev: false, building: false }));
const { guestNotebook } = await import('./scope');

const real = Object.getOwnPropertyDescriptor(globalThis, 'crypto')!;
afterEach(() => { Object.defineProperty(globalThis, 'crypto', real); });

test('on plain http, where browsers offer no digest, a guest has no notebook, and that is no error', async () => {
	expect(await guestNotebook('http://192.168.1.5:3000', 7)).toMatch(/^notebook:v1:.*:guest:[0-9a-f]{64}$/);
	Object.defineProperty(globalThis, 'crypto', { configurable: true, value: { getRandomValues: crypto.getRandomValues.bind(crypto) } });
	expect(await guestNotebook('http://192.168.1.5:3000', 7)).toBeNull();
});
