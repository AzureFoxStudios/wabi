import { expect, test } from 'bun:test';
import { get } from 'svelte/store';
import { noteWatchInit, noteWatchNotice, watchKind, watchNotices, watchTogetherKnown } from './watchPresence';

test('only text and voice channels: a server learns nothing about what people watch in private', () => {
	expect(['text', 'voice'].map(watchKind)).toEqual([true, true]);
	expect(['dm', 'group', 'forum', 'wiki', 'gallery', 'planning', 'lore', 'category', '', null, undefined].filter(watchKind)).toEqual([]);
});

test('a server that never heard of it shows nothing of it', () => {
	const notice = { channelId: 'films', running: true, title: 'Night walk', name: 'mira', userId: 'user-1', viewerCount: 2 };
	expect(get(watchTogetherKnown)).toBe(null);
	noteWatchInit({ watchNotices: { films: notice } });
	expect([get(watchTogetherKnown), get(watchNotices)]).toEqual([false, {}]);
	noteWatchInit({ watchTogether: true, watchNotices: { films: notice } });
	expect([get(watchTogetherKnown), get(watchNotices)]).toEqual([true, { films: notice }]);
	// The last one left, and the line goes.
	noteWatchNotice({ ...notice, running: false });
	expect(get(watchNotices)).toEqual({});
});
