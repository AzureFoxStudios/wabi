import { expect, test } from 'bun:test';
import { arrive, kept, load, lose, moment, openPage, SERVER } from '../../../test/lineFixture';

const { addReaction } = await import('../messageReactions');
const { NO_SERVER_QUEUE_ERROR } = await import('./queue/groupPolicy');
const { getServerSettings } = await import('../serverSettings');

/** What a guest left waiting. They have no account, so only the address says which server it is for. */
const leftWaiting = (id: string, server?: string) => kept.set(`corechat:${id}`, {
	id, key: `corechat:${id}`, scopeId: 'corechat', type: 'add-reaction', status: 'pending', createdAt: 1, server, payload: { channelId: 'hall', messageId: id }
});

test('what a guest left waiting goes out on the server it was meant for, and nowhere else', async () => {
	kept.clear();
	await load();
	leftWaiting('here', SERVER);
	leftWaiting('elsewhere', 'https://b.test');
	leftWaiting('nobody knows');
	const line = await arrive();
	await moment();
	expect(line.all('add-emoji-reaction')).toEqual([{ channelId: 'hall', messageId: 'here' }]);
	// Nobody can tell where the last one belongs, so it does not wait for ever.
	expect([...kept.values()].map(({ id, status, error }) => [id, status, error])).toEqual([
		['elsewhere', 'pending', undefined], ['nobody knows', 'failed', NO_SERVER_QUEUE_ERROR]
	]);
});

test('everything that waits says which server it is for', async () => {
	await openPage();
	await lose();
	await addReaction('hall', 'm1', 'wave');
	await moment();
	expect([...kept.values()].map(({ type, server }) => [type, server])).toEqual([['add-reaction', SERVER]]);
});

/** It waited for a server that never kept one. */
test('a bookmark that an older version left waiting becomes one of this device', async () => {
	kept.clear();
	await load();
	leftWaiting('star', SERVER);
	leftWaiting('no star', SERVER);
	Object.assign(kept.get('corechat:star')!, { type: 'pin-channel', payload: { channelId: 'hall' } });
	Object.assign(kept.get('corechat:no star')!, { type: 'unpin-channel', payload: { channelId: 'tonight' } });
	const line = await arrive();
	await moment();
	expect([...line.all('pin-channel'), ...line.all('unpin-channel'), ...kept.values()]).toEqual([]);
	expect(getServerSettings(SERVER).bookmarkedChannelIds).toEqual(['hall']);
});
