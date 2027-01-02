import { expect, mock, test } from 'bun:test';
import { get, writable } from 'svelte/store';

const kept = new Map<string, string>();
Object.assign(globalThis, { localStorage: { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => void kept.set(key, value) } });
mock.module('./serverUrl', () => ({ getServerUrl: () => 'https://a.test' }));
const told: unknown[] = [];
mock.module('./socketConnection', () => ({ getSocket: () => ({ emit: (...what: unknown[]) => void told.push(what) }) }));
mock.module('./socket-manager', () => ({ currentUser: writable({ id: 'me', dbUserId: 1, status: 'active' }), users: writable([]), serverMembers: writable([]) }));
const { ownPresence, restorePresence, selectPresence } = await import('./presenceControl');
const { storePresence } = await import('./presenceChoice');

test('every place that shows your own status hears of a change made in another one', () => {
	const seen: string[] = [];
	const stop = ownPresence.subscribe((presence) => void seen.push(presence));
	selectPresence('busy');
	selectPresence('invisible');
	expect(seen).toEqual(['active', 'busy', 'invisible']);
	expect(told).toEqual([['set-presence', { presence: 'busy' }], ['set-presence', { presence: 'invisible' }]]);
	// Another window of this server changed it, and the line comes back.
	storePresence('away');
	restorePresence();
	expect(get(ownPresence)).toBe('away');
	stop();
});
