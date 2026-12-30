import { expect, test } from 'bun:test';
import { back, lose, mine, openPage, row, waiting } from '../../test/lineFixture';

const { editMessage } = await import('./messageStore');

test('an edit written without a connection waits, goes out when the line is back, and never looks like a failure', async () => {
	await openPage([mine('m1', 'before')]);
	await lose();
	await editMessage('hall', 'm1', 'after');
	expect(row('m1')).toMatchObject({ text: 'after', deliveryState: 'queued' });
	expect(row('m1')?.deliveryError).toBeUndefined();
	const line = await back();
	expect(line.all('edit-message')).toEqual([{ channelId: 'hall', messageId: 'm1', newText: 'after' }]);
	expect(row('m1')?.deliveryState).toBeUndefined();
	expect(waiting()).toEqual([]);
});

test('the server’s word for an edit takes the mark away, whatever happened to it before', async () => {
	const line = await openPage([mine('m1', 'after', { deliveryState: 'queued', deliveryError: 'old words', deliveryOutcome: 'unknown' })]);
	line.receive('message-edited', { channelId: 'hall', messageId: 'm1', newText: 'after' });
	expect(row('m1')).toMatchObject({ text: 'after', isEdited: true });
	expect(row('m1')?.deliveryState ?? row('m1')?.deliveryError ?? row('m1')?.deliveryOutcome).toBeUndefined();
});
