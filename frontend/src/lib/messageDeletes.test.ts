/** Deleting a message holds until the server has answered: the line can go while it is on its way. */
import { expect, test } from 'bun:test';
import { arrive, back, channelMessages, device, kept, load, lose, mine, moment, openPage, ROOMS, rows, settle, SERVER, told, until } from '../../test/lineFixture';

const { deleteMessage } = await import('./messageStore');
const { editMessage } = await import('./messageEdits');
const { QueueManager } = await import('./wabidb/queue/manager');

type Line = Awaited<ReturnType<typeof openPage>>;
const asked = (line: Line) => line.all('delete-message').map(({ channelId, messageId }) => `${channelId}: ${messageId}`);
const gone = (line: Line, messageId = 'm1') => line.receive('message-deleted', { channelId: 'hall', messageId });
const refuses = (line: Line, answer: object) => line.receive('delete-error', answer);
const both = () => [mine('m1', 'regretted'), mine('m2', 'after it')];
const left = () => rows().map(({ id }) => id);
const NOT_DELETED = 'The message was not deleted. ';

test('without a connection: it goes out with the next one, and with the one after that, until there is an answer', async () => {
	await openPage(both());
	await lose();
	await deleteMessage('hall', 'm1');
	expect([left(), kept.size]).toEqual([['m2'], 1]);
	const first = await back();
	expect(asked(first)).toEqual(['hall: m1']);
	await lose();
	const second = await back();
	expect(asked(second)).toEqual(['hall: m1']);
	gone(second);
	await settle();
	expect([left(), kept.size, told()]).toEqual([['m2'], 0, []]);
	await lose();
	expect(asked(await back())).toEqual([]);
});

test('with a connection: it leaves at once, and once more over the next one, also after the page was loaded again', async () => {
	let line = await openPage(both());
	await deleteMessage('hall', 'm1');
	expect(asked(line)).toEqual(['hall: m1']);
	await settle();
	await lose();
	line = await back();
	expect(asked(line)).toEqual(['hall: m1']);
	await load({ hall: both() });
	line = await arrive();
	await settle();
	expect(asked(line)).toEqual(['hall: m1']);
	gone(line);
	await settle();
	expect([left(), kept.size]).toEqual([['m2'], 0]);
});

test('this device writes it down only when the line has changed: the new one is asked all the same', async () => {
	await openPage(both());
	let written!: () => void;
	device.slow = new Promise((done) => { written = done; });
	const deleting = deleteMessage('hall', 'm1');
	await lose();
	const line = await back();
	expect(asked(line)).toEqual([]);
	written();
	await deleting;
	await settle();
	expect(asked(line)).toEqual(['hall: m1']);
});

test('refused: the message is back where it was, with the reason, and nothing asks again', async () => {
	for (const [answer, reason] of [
		[{ messageId: 'm1', code: 'rank', error: 'You can only delete messages of members of lower rank' }, 'You can only delete messages of members of lower rank'],
		// Without a message it means the whole room.
		[{ channelId: 'hall', error: 'Channel access denied' }, "You can't write in this room."]
	] as const) {
		const line = await openPage(both());
		await deleteMessage('hall', 'm1');
		refuses(line, answer);
		await settle();
		expect([left(), kept.size]).toEqual([['m1', 'm2'], 0]);
		expect(told()).toEqual([NOT_DELETED + reason]);
		await lose();
		expect(asked(await back())).toEqual([]);
	}
});

test('refused for a message with an edit that has no answer: it is back as the server has it, and nothing is left of the edit', async () => {
	for (const withALine of [false, true]) {
		let line = await openPage(both());
		if (!withALine) await lose();
		await editMessage('hall', 'm1', 'better words');
		await deleteMessage('hall', 'm1');
		if (!withALine) line = await back();
		refuses(line, { messageId: 'm1', code: 'rank', error: 'No.' });
		await settle();
		// One that left over this line came before the delete.
		expect(rows()[0]).toMatchObject({ id: 'm1', text: withALine ? 'better words' : 'regretted' });
		expect([rows()[0].deliveryState, Boolean(rows()[0].isEdited), kept.size]).toEqual([undefined, withALine, 0]);
		expect(line.all('edit-message')).toHaveLength(withALine ? 1 : 0);
	}
});

test('the server does not find it: it is gone, and that is what was wanted', async () => {
	const line = await openPage(both());
	await deleteMessage('hall', 'm1');
	refuses(line, { messageId: 'm1', error: 'Message not found in channel' });
	await settle();
	expect([left(), kept.size, told()]).toEqual([['m2'], 0, []]);
});

test('a device that can keep nothing: without a connection the message stays, and its writer knows why', async () => {
	await openPage(both());
	await lose();
	device.full = true;
	await deleteMessage('hall', 'm1');
	expect(left()).toEqual(['m1', 'm2']);
	expect(told()).toEqual([`${NOT_DELETED}This device could not keep it for later.`]);
});

test('somebody joined the group meanwhile: it goes out all the same, for as long as its writer is in there. After that they are told that the message is still there', async () => {
	const trip = { id: 'group-1', type: 'group', name: 'Trip', ownerId: 'user-1', members: ['user-1', 'user-2'], membershipRevision: '1' };
	ROOMS.push(trip);
	try {
		await openPage();
		channelMessages.update((all) => ({ ...all, 'group-1': [mine('g1', 'regretted')] }));
		await lose();
		await deleteMessage('group-1', 'g1');
		Object.assign(trip, { members: ['user-1', 'user-2', 'user-3'], membershipRevision: '2' });
		expect(asked(await back())).toEqual(['group-1: g1']);
		await lose();
		ROOMS.pop();
		expect(asked(await back())).toEqual([]);
		expect([kept.size, told()]).toEqual([0, [`${NOT_DELETED}You are no longer in this group.`]]);
	} finally { if (ROOMS.includes(trip)) ROOMS.pop(); }
});

test('deleted in another tab: this one asks for it when that one has no connection, and not when it has just asked itself', async () => {
	const line = await openPage(both());
	const otherTab = new QueueManager();
	otherTab.onChange(() => {});
	await otherTab.keepDelete({ channelId: 'hall', messageId: 'm2' }, true);
	await moment(30);
	expect(asked(line)).toEqual([]);
	await otherTab.settleDelete('m2');
	await otherTab.keepDelete({ channelId: 'hall', messageId: 'm1' }, false);
	await until(() => asked(line).length > 0);
	expect(asked(line)).toEqual(['hall: m1']);
});

test('one that an earlier Wabi kept goes out once, and is gone from here then', async () => {
	await openPage(both());
	const authority = { realm: JSON.stringify([SERVER, '1']) };
	const old = { id: 'random', key: 'corechat:random', scopeId: 'corechat', type: 'delete-message', status: 'pending', createdAt: 1, authority, payload: { channelId: 'hall', messageId: 'm1' } };
	kept.set(old.key, old);
	await load({ hall: both() });
	const line = await arrive();
	await settle();
	expect([asked(line), kept.size]).toEqual([['hall: m1'], 0]);
});
