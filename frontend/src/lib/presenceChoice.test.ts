import { expect, mock, test } from 'bun:test';

const kept = new Map<string, string>();
Object.assign(globalThis, { localStorage: { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => void kept.set(key, value) } });
mock.module('./serverUrl', () => ({ getServerUrl: () => 'https://a.test' }));
const { carryPresence, getStoredPresence, storePresence } = await import('./presenceChoice');

test('each server has its own status, and it comes along to another address of the same community', () => {
	storePresence('invisible');
	storePresence('away', 'https://a-two.test');
	expect([getStoredPresence(), getStoredPresence('https://b.test')]).toEqual(['invisible', 'active']);
	carryPresence('https://a.test', 'https://a-two.test');
	expect(getStoredPresence('https://a-two.test')).toBe('invisible');
});
