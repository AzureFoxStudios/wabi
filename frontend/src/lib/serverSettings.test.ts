import { beforeEach, expect, mock, test } from 'bun:test';

mock.module('$app/environment', () => ({ browser: true, building: false, dev: false }));

const HERE = 'https://a.example';
const THERE = 'https://b.example';
const kept = new Map<string, string>();
Object.assign(globalThis, {
	window: Object.assign(new EventTarget(), { location: { origin: HERE, hostname: 'a.example', protocol: 'https:', search: '' } }),
	localStorage: {
		getItem: (key: string) => kept.get(key) ?? null,
		setItem: (key: string, value: string) => void kept.set(key, value),
		removeItem: (key: string) => void kept.delete(key)
	}
});

const { bookmarkChannel, clearServerMutedChannelIds, getServerSettings, isServerChannelMuted, toggleServerMutedChannelId, updateServerSetting } =
	await import('./serverSettings');
const stored = () => JSON.parse(kept.get('wabi.serverSettings') ?? '{}');

beforeEach(() => {
	for (const server of [HERE, THERE]) {
		for (const id of getServerSettings(server).bookmarkedChannelIds) bookmarkChannel(id, false, server);
		clearServerMutedChannelIds(server);
		updateServerSetting('spoilAll', false, server);
	}
});

test('a bookmark is kept on this device, for this server only', () => {
	bookmarkChannel('ch_1', true, HERE);
	bookmarkChannel(' ch_2 ', true, HERE);
	bookmarkChannel('ch_1', true, HERE);
	expect(getServerSettings(HERE).bookmarkedChannelIds).toEqual(['ch_2', 'ch_1']);
	expect(getServerSettings(THERE).bookmarkedChannelIds).toEqual([]);
	expect(stored()[HERE].bookmarkedChannelIds).toEqual(['ch_2', 'ch_1']);

	bookmarkChannel('ch_2', false, HERE);
	bookmarkChannel('never', false, HERE);
	bookmarkChannel('', true, HERE);
	expect(getServerSettings(HERE).bookmarkedChannelIds).toEqual(['ch_1']);
});

test('a bookmark, a mute and the spoiler setting do not wipe each other out', () => {
	bookmarkChannel('ch_1', true, HERE);
	toggleServerMutedChannelId('ch_2', HERE);
	updateServerSetting('spoilAll', true, HERE);
	updateServerSetting('spoilAll', false, HERE);
	expect(getServerSettings(HERE)).toMatchObject({ bookmarkedChannelIds: ['ch_1'], mutedChannelIds: ['ch_2'], spoilAll: false });
	clearServerMutedChannelIds(HERE);
	expect(getServerSettings(HERE).bookmarkedChannelIds).toEqual(['ch_1']);

	// Nothing of a server is kept once nothing is set for it.
	bookmarkChannel('ch_1', false, HERE);
	expect(stored()[HERE]).toBeUndefined();
});

test('asking whether a channel is muted tells the truth', () => {
	expect(isServerChannelMuted('ch_2', HERE)).toBe(false);
	toggleServerMutedChannelId('ch_2', HERE);
	expect(isServerChannelMuted('ch_2', HERE)).toBe(true);
	expect(isServerChannelMuted('ch_2', THERE)).toBe(false);
	toggleServerMutedChannelId('ch_2', HERE);
	expect(isServerChannelMuted('ch_2', HERE)).toBe(false);
});

test('what another window changed meanwhile stays', () => {
	bookmarkChannel('ch_1', true, HERE);
	// The other window has written, and this one has not heard of it yet.
	const theirs = stored();
	theirs[HERE].bookmarkedChannelIds.push('ch_9');
	theirs[THERE] = { ...theirs[HERE], mutedChannelIds: ['ch_7'], bookmarkedChannelIds: [] };
	kept.set('wabi.serverSettings', JSON.stringify(theirs));

	bookmarkChannel('ch_2', true, HERE);
	expect(getServerSettings(HERE).bookmarkedChannelIds).toEqual(['ch_1', 'ch_9', 'ch_2']);
	expect(isServerChannelMuted('ch_7', THERE)).toBe(true);
	toggleServerMutedChannelId('ch_7', THERE);
	expect(stored()[THERE]).toBeUndefined();
});
