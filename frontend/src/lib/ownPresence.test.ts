import { expect, mock, test } from 'bun:test';
import { get, writable } from 'svelte/store';
import en from './i18n/locales/en.json';
import es from './i18n/locales/es.json';
import th from './i18n/locales/th.json';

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

test('the status that is stored as "busy" has one name, wherever it is read', () => {
	for (const words of [en, es, th]) {
		expect(words.main_layout.status_busy).toBe(words.user.status.busy);
		expect(Object.keys(words.profile_settings)).not.toContain('presence_busy');
	}
	expect(en.user.status.busy).toBe('Do not disturb');
});
