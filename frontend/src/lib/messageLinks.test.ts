import { expect, mock, test } from 'bun:test';
mock.module('$app/environment', () => ({ browser: false, dev: false, building: false }));
mock.module('./groupAccess', () => ({ groupMembership: { acceptsContent: () => true } }));
mock.module('$lib/wabidb', () => ({ getWabiDB: () => null }));
mock.module('./socketConnection', () => ({ getSocket: () => null, connected: { subscribe: () => () => {} } }));
mock.module('./channelStore', () => ({ channels: { subscribe: () => () => {} } }));
mock.module('./channelNavigation', () => ({ openChannel: () => {} }));
const { messageLink, readMessageLink } = await import('./messageLinks');
const { pinnedIn } = await import('./channelPins');

test('a copied link names its room and message again', () => {
	const link = messageLink({ origin: 'https://wabi.example', pathname: '/' }, 'ch_ä/b', 'msg_1');
	expect(readMessageLink(new URL(link).hash)).toEqual({ channelId: 'ch_ä/b', messageId: 'msg_1' });
	for (const other of ['', '#admin', '#channel/x', '#channel/x/message/', '#channel/%E0%A4%A/message/x']) expect(readMessageLink(other)).toBeNull();
});

test('a pin further back is listed, and a row on screen has the last word', () => {
	const row = (id: string, timestamp: number, isPinned: boolean) => ({ id, timestamp, isPinned }) as never;
	const list = pinnedIn([row('b', 2, false), row('c', 3, true)], [row('a', 1, true), row('b', 2, true)]);
	expect(list.map((message) => message.id)).toEqual(['a', 'c']);
});
