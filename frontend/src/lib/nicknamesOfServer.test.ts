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
const met = (serverUrl: string, id: number) => ({ serverUrl, stableUserId: `user-${id}`, dbUserId: id });
values.set('wabi.peopleTracker.v1', JSON.stringify({ 1: met('https://a.test', 2), 2: met('https://b.test', 3), 3: met('https://a.test', 3) }));
values.set('wabi.localNicknames.v1', JSON.stringify({ 'user-2': 'Olga', 'user-3': 'whose?' }));
const nicknames = await import('./localNicknames');
const person = (id: number) => ({ id: `s${id}`, dbUserId: id, username: `name ${id}` }) as never;

test('a nickname from before goes to the only server where this device met that account', () => {
	expect(get(nicknames.localNicknamesStore)).toEqual({ 'user-2': 'Olga' });
	expect(nicknames.resolveUserDisplayName(person(3))).toBe('name 3');
});

test('a nickname is for one person on one server', () => {
	here = 'https://b.test';
	expect(nicknames.resolveUserDisplayName(person(2))).toBe('name 2');
	nicknames.setLocalNicknameForUser(person(2), 'Boris');
	expect(get(nicknames.localNicknamesStore)).toEqual({ 'user-2': 'Boris' });
	nicknames.clearAllLocalNicknames();
	expect(nicknames.getLocalNicknameForUser(person(2))).toBe('');
	here = 'https://a.test';
	nicknames.setLocalNicknameForUser(person(5), 'Fifth');
	nicknames.clearLocalNicknameForUser(person(5));
	expect(get(nicknames.localNicknamesStore)).toEqual({ 'user-2': 'Olga' });
});
