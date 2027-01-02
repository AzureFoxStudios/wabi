/** A private chat that was deleted without a connection goes once, and whoever deleted it hears when it stays. */
import { beforeEach, expect, mock, test } from 'bun:test';
import { get } from 'svelte/store';
import { arrive, back, kept, load, lose, moment, openPage, ROOMS, server, settle, silence, told } from '../../../test/lineFixture';

const realE2ee = await import('../e2ee');
mock.module('../e2ee', () => ({ ...realE2ee, standing: () => 'readable', encryptMessageForChannel: async () => null }));
const { channels } = await import('../channelStore');
const { sendMessage } = await import('../messageStore');
const { deleteDM } = await import('../socket');

const KAI = { id: 'dm-user-1-user-2', type: 'dm', name: 'kai', members: ['user-1', 'user-2'] };
const ASKED = [{ channelId: KAI.id }];
type Line = Awaited<ReturnType<typeof openPage>>;
const asked = (line: Line) => line.all('delete-dm');
const isThere = () => get(channels).some(({ id }) => id === KAI.id);
/** Deleted while there was no connection, with a yes. */
async function deletedOffline(): Promise<void> {
	await openPage();
	await lose();
	expect(await deleteDM(KAI.id)).toEqual({ ok: true, queued: true });
}
beforeEach(() => { server.run = 'one'; ROOMS.splice(2, ROOMS.length, { ...KAI }); });

test('it goes with the next connection, however often it was pressed, and nothing of it stays on the device', async () => {
	await deletedOffline();
	// Between two attempts to connect there is no socket at all.
	await silence();
	expect(await deleteDM(KAI.id)).toEqual({ ok: true, queued: true });
	expect(kept.size).toBe(1);
	const line = await back();
	expect([asked(line), isThere()]).toEqual([ASKED, true]);
	line.receive('dm-deleted', { channelId: KAI.id });
	await settle();
	expect([asked(line), kept.size, isThere(), told()]).toEqual([ASKED, 0, false, []]);
});

test('the server says no: it is still there, and whoever deleted it hears why', async () => {
	await deletedOffline();
	const line = await back();
	// That one is about another chat.
	line.receive('dm-error', { channelId: 'dm-user-1-user-3', error: 'Not a DM channel' });
	expect(told()).toEqual([]);
	line.receive('dm-error', { channelId: KAI.id, error: 'You are timed out in this conversation.' });
	await settle();
	expect([kept.size, isThere(), told()]).toEqual([0, true, ['The conversation with kai was not deleted. You are timed out in this conversation.']]);
	// It is done with, also over the next line.
	await lose();
	expect(asked(await back())).toEqual([]);
});

test('the line goes before the answer: the next list of rooms says what became of it. It never goes a second time, or it would take along what came since', async () => {
	for (const worked of [false, true]) for (const reloaded of [false, true]) {
		ROOMS.splice(2, ROOMS.length, { ...KAI });
		await deletedOffline();
		expect(asked(await back())).toEqual(ASKED);
		await lose();
		expect(kept.size).toBe(1);
		if (worked) ROOMS.pop();
		if (reloaded) await load();
		const next = await (reloaded ? arrive() : back());
		await moment();
		expect([worked, asked(next), kept.size, told()]).toEqual([worked, [], 0, worked ? [] : ['The conversation with kai was not deleted. The server gave no answer.']]);
	}
});

test('deleted on another device meanwhile: nobody is asked, and nobody hears of it', async () => {
	await deletedOffline();
	ROOMS.pop();
	const line = await back();
	await moment();
	expect([asked(line), kept.size, told()]).toEqual([[], 0, []]);
});

test('what was written there before has its answer first, and what was written since waits until the chat is gone, also what is written when there is a connection again', async () => {
	for (const connected of [false, true]) {
		await openPage();
		await lose();
		await sendMessage(KAI.id, 'one more thing');
		await deleteDM(KAI.id);
		if (!connected) await sendMessage(KAI.id, 'hello again');
		const line = await back();
		const out = () => line.sent.flatMap(([event, data]) => (event === 'message' ? [data.text] : event === 'delete-dm' ? ['deleted'] : []));
		if (connected) await sendMessage(KAI.id, 'hello again');
		await moment();
		expect(out()).toEqual(['one more thing']);
		const { clientMessageId } = line.all('message')[0];
		line.receive('message-accepted', { channelId: KAI.id, clientMessageId, messageId: 'm1', timestamp: Date.now() });
		await moment();
		expect(out()).toEqual(['one more thing', 'deleted']);
		line.receive('dm-deleted', { channelId: KAI.id });
		await moment();
		expect(out()).toEqual(['one more thing', 'deleted', 'hello again']);
	}
});
