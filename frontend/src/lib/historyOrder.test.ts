import { expect, test } from 'bun:test';
import { get } from 'svelte/store';
import '../../test/callCoreFixture';
import type { Message } from './socket-types';

const { mergeHistoryMessages } = await import('./socketConnectionCore');
const { _applyHistoryPage } = await import('./messagePagination');
const { channelMessages } = await import('./messageStore');

const said = (words: string, timestamp: number) => ({ id: words, text: words, timestamp, user: 'a', type: 'text' }) as unknown as Message;
const words = (rows: Message[]) => rows.map((message) => message.text).join(' ');
const page = (kind: 'before' | 'after', rows: Message[]) => _applyHistoryPage(
	{ key: 'hall', kind, purpose: {}, options: {}, changed: new Set(), gone: new Set(), arrived: new Set() } as never,
	rows, { hasMore: true }, mergeHistoryMessages
);

test('messages of the same millisecond stay in the order they were said where two pages meet', () => {
	channelMessages.set({ hall: [said('d', 3), said('e', 3), said('f', 4)] });
	page('before', [said('a', 1), said('b', 3), said('c', 3)]);
	expect(words(get(channelMessages).hall)).toBe('a b c d e f');
	page('after', [said('g', 4), said('h', 4)]);
	expect(words(get(channelMessages).hall)).toBe('a b c d e f g h');
});

test('a page that overlaps renews what is there, in its place', () => {
	const rows = mergeHistoryMessages([said('d', 3), said('e', 3)], [said('c', 3), { ...said('d', 3), text: 'D' }], true);
	expect(words(rows)).toBe('c D e');
});

test('an older page goes above, and what was not sent stays at the end', () => {
	const unsent = { ...said('soup', 2), id: 'optimistic:hall:1', clientMessageId: 'optimistic:hall:1', deliveryState: 'failed' } as Message;
	channelMessages.set({ hall: [said('c', 3), said('d', 4), unsent] });
	page('before', [said('a', 1), said('b', 2)]);
	expect(words(get(channelMessages).hall)).toBe('a b c d soup');
});
