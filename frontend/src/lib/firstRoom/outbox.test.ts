/** What the small room writes down, in the hands of the real app: its queue, its connection and its rows. */
import { beforeEach, expect, test } from 'bun:test';
import { arrive, kept, load, openPage, rows, server, settle } from '../../../test/lineFixture';
import { sentFromElsewhere } from '$lib/wabidb';
import { outboxOf } from './outbox';
import { talkIn } from './talk';

const NAME = 'optimistic:1-2-3-4', hall = outboxOf('hall');
const accepted = { channelId: 'hall', clientMessageId: NAME, messageId: 'm1', timestamp: Date.now() };
beforeEach(async () => { server.run = 'run 1'; await openPage(); });

test('the page closes while a message is on its way: the app sends the same one again, and it stands there once', async () => {
	await hall.note(NAME, 'hello', 'run 1');
	await load();
	const line = await arrive();
	line.receive('channel-messages', { channelId: 'hall', messages: [] });
	expect(rows().map(({ text }) => text)).toEqual(['hello']);
	expect(line.all('message')).toMatchObject([{ channelId: 'hall', text: 'hello', type: 'text', clientMessageId: NAME }]);
	line.receive('message-accepted', accepted);
	await settle();
	expect(rows().map(({ id, text }) => [id, text])).toEqual([['m1', 'hello']]);
	expect(kept.size).toBe(0);
});

test('the page closes before a message could leave: the app sends it, and not while the small room is still at it', async () => {
	await hall.waits(NAME, 'hello', false);
	expect(kept.size).toBe(1);
	await load();
	const line = await arrive();
	line.receive('channel-messages', { channelId: 'hall', messages: [] });
	expect(line.all('message')).toEqual([]);
	sentFromElsewhere.clear(); // the page is opened anew, and remembers nothing of it
	await load();
	const next = await arrive();
	next.receive('channel-messages', { channelId: 'hall', messages: [] });
	expect(next.all('message')).toMatchObject([{ channelId: 'hall', text: 'hello', clientMessageId: NAME }]);
	next.receive('message-accepted', accepted);
	await settle();
	expect(rows().map(({ id, text }) => [id, text])).toEqual([['m1', 'hello']]);
	expect(kept.size).toBe(0);
});

test('what somebody sends in the moment the small room goes, the app sends', async () => {
	await load();
	const line = await arrive();
	line.receive('channel-messages', { channelId: 'hall', messages: [] });
	const going = talkIn('hall', { id: 'me', name: 'Me' }, async () => { throw new TypeError('offline'); }, hall, { name: () => NAME });
	going.stop();
	going.send('hello');
	await settle();
	expect(line.all('message')).toMatchObject([{ channelId: 'hall', text: 'hello', clientMessageId: NAME }]);
});

test('without the word of the server the app does not send it again by itself, and shows it', async () => {
	await hall.note(NAME, 'hello', undefined);
	await load();
	const line = await arrive();
	line.receive('channel-messages', { channelId: 'hall', messages: [] });
	expect(line.all('message')).toEqual([]);
	expect(rows().map(({ text }) => text)).toEqual(['hello']);
	expect(kept.size).toBe(1);
});

test('once the server has answered nothing of it is left, whatever it said', async () => {
	await hall.note(NAME, 'hello', 'run 1');
	await hall.there(NAME, 'm1', accepted.timestamp);
	expect(kept.size).toBe(0);
	await hall.note(NAME, 'too long', 'run 1');
	await hall.back(NAME);
	expect(kept.size).toBe(0);
	await load();
	expect((await arrive()).all('message')).toEqual([]);
	expect(rows()).toEqual([]);
});
