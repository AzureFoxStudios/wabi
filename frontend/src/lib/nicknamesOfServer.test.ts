import { expect, mock, test } from 'bun:test';
import { get } from 'svelte/store';

mock.module('$app/environment', () => ({ browser: true, dev: false, building: false }));
const values = new Map<string, string>();
Object.assign(globalThis, {
	localStorage: { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => void values.set(key, value), removeItem: (key: string) => void values.delete(key) },
	window: { addEventListener: () => {} }
});
let here = 'https://a.test';
mock.module('./serverUrl', () => ({ getServerUrl: () => here, normalizeServerUrl: (url: string) => url, resolveServerUrl: () => ({ url: here }) }));
const met = (serverUrl: string, id: number, handleSnapshot: string | null = null) => ({ serverUrl, stableUserId: `user-${id}`, dbUserId: id, handleSnapshot });
const BEFORE = 'wabi.localNicknames.v1';
let starts = 0;
/** The app starts on a device that has met these people and still has these nicknames from before. */
async function start(people: ReturnType<typeof met>[], before: Record<string, string> | null) {
	const tracker = await import('./peopleTracker');
	const all = people.map((person) => ({ ...person, key: tracker.getServerScopedUserKey({ id: person.stableUserId, dbUserId: person.dbUserId }, person.serverUrl) }));
	tracker.peopleTrackerStore.set(Object.fromEntries(all.map((person) => [person.key, person])) as never);
	if (before) { values.delete('wabi.localNicknames.v2'); values.set(BEFORE, JSON.stringify(before)); }
	here = 'https://a.test';
	return await import(`./localNicknames?start=${++starts}`) as typeof import('./localNicknames');
}
const person = (id: number) => ({ id: `s${id}`, dbUserId: id, username: `name ${id}` }) as never;
const at = (nicknames: typeof import('./localNicknames'), server: string) => { here = server; return [2, 3, 4].map((id) => nicknames.getLocalNicknameForUser(person(id)) || null); };

test('with one server every nickname from before belongs there, also of somebody this device never met', async () => {
	const nicknames = await start([met('https://a.test', 9)], { 'user-2': 'Olga', 'user-3': 'Third' });
	expect(at(nicknames, 'https://a.test')).toEqual(['Olga', 'Third', null]);
	// The version from before still finds its own.
	expect(JSON.parse(values.get(BEFORE)!)).toEqual({ 'user-2': 'Olga', 'user-3': 'Third' });
});

test('with several, a nickname from before goes to the only one where this device met that account, or to the same person at each address', async () => {
	const people = [met('https://a.test', 2), met('https://b.test', 3, 'boris'), met('https://a.test', 3, 'anna'), met('https://a.test', 4, 'same'), met('http://127.0.0.1:41001', 4, 'same')];
	const nicknames = await start(people, { 'user-2': 'Olga', 'user-3': 'whose?', 'user-4': 'Friend' });
	expect(at(nicknames, 'https://a.test')).toEqual(['Olga', null, 'Friend']);
	expect(at(nicknames, 'http://127.0.0.1:41001')).toEqual([null, null, 'Friend']);
	expect(at(nicknames, 'https://b.test')).toEqual([null, null, null]);
	// Settings counts the one that fits nowhere too, and it finds its place once that is clear.
	expect(get(nicknames.localNicknameCount)).toBe(4);
	expect(at(await start(people.filter((one) => one.handleSnapshot !== 'boris'), null), 'https://a.test')).toEqual(['Olga', 'whose?', 'Friend']);
});

test('a tab from before does not reach the nicknames of this one', async () => {
	const nicknames = await start([met('https://a.test', 2)], { 'user-2': 'Olga' });
	nicknames.setLocalNicknameForUser(person(3), 'Third');
	values.set(BEFORE, JSON.stringify({ 'user-2': 'Olga again', 'user-4': 'late' }));
	expect(at(await start([met('https://a.test', 2)], null), 'https://a.test')).toEqual(['Olga', 'Third', null]);
});

test('a nickname is for one person on one server, and clearing takes them all', async () => {
	const nicknames = await start([met('https://a.test', 2)], { 'user-2': 'Olga' });
	here = 'https://b.test';
	expect(nicknames.resolveUserDisplayName(person(2))).toBe('name 2');
	nicknames.setLocalNicknameForUser(person(2), 'Boris');
	expect(get(nicknames.localNicknamesStore)).toEqual({ 'user-2': 'Boris' });
	nicknames.clearLocalNicknameForUser(person(2));
	expect(at(nicknames, 'https://a.test')).toEqual(['Olga', null, null]);
	here = 'https://b.test';
	nicknames.setLocalNicknameForUser(person(2), 'Boris');
	nicknames.clearAllLocalNicknames();
	expect([get(nicknames.localNicknameCount), at(nicknames, 'https://a.test')[0], values.has(BEFORE)]).toEqual([0, null, false]);
	expect(at(await start([met('https://a.test', 2)], null), 'https://a.test')).toEqual([null, null, null]);
});
