import { beforeEach, expect, mock, test } from 'bun:test';
import { get } from 'svelte/store';

let account = 1;
let read: () => Promise<string[] | null>;
let saved: { on: string[]; off: string[] }[];
let answer: (on: string[], off: string[]) => string[] | null;
let locked: Set<string>;
let joined: string[];
mock.module('$lib/api/channelAccess', () => ({ ensureChannelMembership: async (id: string) => { if (locked.has(id)) throw new Error('no'); joined.push(id); } }));
mock.module('$lib/api/utils', () => ({ getApiBase: () => 'https://fixture.invalid' }));
mock.module('$lib/authSession', () => ({ getStoredDbUserId: () => account }));
mock.module('./pushClient', () => ({
	getPushChannelPrefs: () => read(),
	changePushChannelPrefs: async (on: string[], off: string[]) => { saved.push({ on, off }); return answer(on, off); }
}));
const { loadPushChannelChoice, pushChannelChoice, switchPushChannels } = await import('./pushChannelChoice');
const shown = () => { const { state, on } = get(pushChannelChoice); return [state, [...on].sort()]; };

beforeEach(async () => {
	saved = []; joined = []; locked = new Set();
	let server = ['a'];
	read = async () => server;
	answer = (on, off) => (server = [...new Set([...server, ...on])].filter((id) => !off.includes(id)));
	account += 1;
	await loadPushChannelChoice();
});

test('only what changes is sent, and what the server answers is shown', async () => {
	expect(shown()).toEqual(['ready', ['a']]);
	expect(await switchPushChannels(['a', 'b', 'c'], true)).toEqual({ saved: true, changed: ['b', 'c'], closed: [] });
	expect(saved).toEqual([{ on: ['b', 'c'], off: [] }]);
	expect(joined.sort()).toEqual(['b', 'c']);
	expect(await switchPushChannels(['a', 'b'], false)).toEqual({ saved: true, changed: ['a', 'b'], closed: [] });
	expect(joined.length).toBe(2);
	expect(shown()).toEqual(['ready', ['c']]);
});

test('a channel that cannot be joined stays off, the others go on', async () => {
	locked.add('b');
	expect(await switchPushChannels(['b', 'c'], true)).toEqual({ saved: true, changed: ['c'], closed: ['b'] });
	expect(shown()).toEqual(['ready', ['a', 'c']]);
	expect(await switchPushChannels(['b'], true)).toEqual({ saved: true, changed: [], closed: ['b'] });
	expect(saved.length).toBe(1);
});

test('a refusal says so and shows what was there', async () => {
	answer = () => null;
	expect(await switchPushChannels(['b'], true)).toEqual({ saved: false });
	expect(shown()).toEqual(['ready', ['a']]);
});

test('a failed read is not "all off", and another account starts anew', async () => {
	read = async () => null;
	await loadPushChannelChoice();
	expect(shown()).toEqual(['failed', []]);
	read = async () => ['z'];
	account += 1;
	const loading = loadPushChannelChoice();
	expect(shown()).toEqual(['loading', []]);
	await loading;
	expect(shown()).toEqual(['ready', ['z']]);
});

test('a slow read never overrules a change made meanwhile', async () => {
	let late!: (list: string[]) => void;
	read = () => new Promise((done) => { late = done; });
	const loading = loadPushChannelChoice();
	await switchPushChannels(['b'], true);
	late(['a']);
	await loading;
	expect(shown()).toEqual(['ready', ['a', 'b']]);
});
