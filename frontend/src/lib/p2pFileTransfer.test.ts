import { afterEach, beforeEach, describe, expect, jest, mock, test } from 'bun:test';
import { get } from 'svelte/store';
import { FakePeer, installFakeLine, settled, type FakeChannel } from '../../test/fakeDataLine';

mock.module('$app/environment', () => ({ browser: false, dev: false, building: false }));
/** What reached the disk of this device. */
const saved: { name: string; text: Promise<string> }[] = [];
let saving = 'download-requested';
mock.module('./workspaces/fileExport', () => ({
	saveToComputer: async (name: string, blob: Blob) => {
		saved.push({ name, text: blob.text() });
		return saving;
	}
}));
installFakeLine();

(await import('$lib/i18n')).initI18n();
const { clearAuthSession } = await import('./authSession');
const { socket } = await import('./socketConnectionState');
const { activeTransfers, incomingFileOffers, transferHistory } = await import('./fileTransfers');
const transport = await import('./p2pFileTransfer');
const { cancelTransfer, handleP2PAnswer, handleP2PIceCandidate, handleP2PIncomingOffer, handleP2PRefused, restartTransfer } = transport;

const KAI = { id: 'user-2', name: 'kai' };
const send = (file: File, options?: { nameless?: boolean }) => transport.sendFileP2P(KAI, file, options);
const accept = (id: string) => transport.acceptFileTransfer(id);
const reject = (id: string) => transport.rejectFileTransfer(id);

/** What this device said to the server. */
let said: { event: string; data: any }[] = [];
const offers = () => said.filter(({ event }) => event === 'p2p-offer').map(({ data }) => data);
/** The short words that travel in place of an answer. */
const words = () => said.filter(({ event }) => event === 'p2p-answer').map(({ data }) => [data.targetId, data.answer.type]);

const bytes = (text: string) => new TextEncoder().encode(text).buffer as ArrayBuffer;
const file = (text: string, name = 'plan.txt') => new File([text], name);
const row = (id: string) => get(activeTransfers).find((transfer) => transfer.id === id);
const filed = (id: string) => get(transferHistory).find((entry) => entry.transfer.id === id)?.transfer;
const listed = () => get(incomingFileOffers).map((offer) => offer.fileName);
const peer = () => FakePeer.made.at(-1)!;
/** Waits for something that takes a few turns, like reading a file. */
async function until(good: () => unknown): Promise<void> {
	for (let turn = 0; turn < 200 && !good(); turn += 1) await settled();
}

/** kai offers a file. */
function offer(id: string, change: Partial<{ fileName: string; fileSize: number; senderId: string; senderUsername: string }> = {}): void {
	handleP2PIncomingOffer({ transferId: id, senderId: KAI.id, senderUsername: KAI.name, fileName: 'plan.txt', fileSize: 5, offer: { type: 'offer', sdp: 'their offer' }, ...change });
}
const answer = (id: string, content: object, senderId = KAI.id) => handleP2PAnswer({ transferId: id, senderId, answer: content as RTCSessionDescriptionInit });

/** An offer that is on its way to kai: nobody has answered yet. */
async function offered(what: File, options?: { nameless?: boolean }): Promise<string> {
	const going = send(what, options);
	await settled();
	peer().gathered();
	return going;
}
/** kai said yes and the two devices are connected. */
async function sending(what: File, options?: { nameless?: boolean }): Promise<{ id: string; pc: FakePeer; channel: FakeChannel }> {
	const id = await offered(what, options);
	const pc = peer();
	await answer(id, { type: 'answer', sdp: 'his answer', by: 'phone' });
	pc.channel!.open();
	return { id, pc, channel: pc.channel! };
}
/** An offer from kai, accepted here, with his channel open. */
async function receiving(id: string, change: Parameters<typeof offer>[1] = {}): Promise<{ pc: FakePeer; channel: FakeChannel }> {
	offer(id, change);
	const accepted = accept(id);
	await settled();
	const pc = peer();
	pc.gathered();
	await accepted;
	const channel = pc.arrive();
	channel.receive({ type: 'file-meta', fileName: 'other.txt', fileSize: 999 });
	return { pc, channel };
}

beforeEach(() => {
	FakePeer.reset();
	said = [];
	saved.length = 0;
	saving = 'download-requested';
	activeTransfers.set([]);
	transferHistory.set([]);
	incomingFileOffers.set([]);
	socket.set({ id: 'socket-1', connected: true, emit: (event: string, data: any) => void said.push({ event, data }) });
});
afterEach(() => jest.useRealTimers());

describe('a file sent straight to another device', () => {
	test('is offered once every way to reach this device is known, not before', async () => {
		const going = send(file('hello'));
		await settled();
		peer().onicecandidate?.({ candidate: { toJSON: () => ({ candidate: 'one way' }) } });
		expect(said).toEqual([]);
		peer().gathered();
		const id = await going;
		expect(said).toHaveLength(1);
		expect(offers()[0]).toMatchObject({ transferId: id, targetId: 'user-2', fileName: 'plan.txt', fileSize: 5, offer: { type: 'offer', sdp: 'my offer' } });
	});

	test('keeps its name off the server when it should; the other device hears it directly', async () => {
		const { channel } = await sending(file('hello', 'secret plan.txt'), { nameless: true });
		expect(JSON.stringify(said)).not.toContain('secret');
		expect(channel.words()[0]).toMatchObject({ type: 'file-meta', fileName: 'secret plan.txt' });
	});

	test('is complete when the other side has it all, not when it has left', async () => {
		const { id, pc, channel } = await sending(file('hello'));
		await until(() => channel.words().some((word) => word.type === 'file-complete'));
		expect(channel.bytes()).toBe(5);
		expect(row(id)?.status).toBe('verifying');
		channel.receive({ type: 'transfer-control', action: 'received' });
		expect(row(id)?.status).toBe('complete');
		expect(filed(id)?.status).toBe('complete');
		expect(pc.connectionState).toBe('closed');
	});

	test('may be empty', async () => {
		const { id, channel } = await sending(file(''));
		await until(() => channel.words().length > 1);
		expect(channel.words().map((word) => word.type)).toEqual(['file-meta', 'file-complete']);
		channel.receive({ type: 'transfer-control', action: 'received' });
		expect(row(id)).toMatchObject({ status: 'complete', progress: 1 });
	});

	test('that cannot be read fails and says so, on both sides', async () => {
		const gone = Object.assign(file('hello'), { slice: () => ({ arrayBuffer: () => Promise.reject(new Error('NotReadableError')) }), arrayBuffer: () => Promise.reject(new Error('NotReadableError')) });
		const { id, channel } = await sending(gone);
		await until(() => row(id)?.status !== 'transferring');
		expect(row(id)).toMatchObject({ status: 'failed', note: { key: 'transfer.why_unreadable' } });
		expect(channel.words().at(-1)).toMatchObject({ action: 'broken' });
	});

	test('waits while the line is full and goes on when there is room', async () => {
		const id = await offered(file('x'.repeat(200_000)));
		const channel = peer().channel!;
		await answer(id, { type: 'answer', sdp: 'his answer' });
		channel.bufferedAmount = 2_000_000;
		channel.open();
		await settled();
		await settled();
		expect(channel.bytes()).toBe(0);
		channel.bufferedAmount = 0;
		channel.onbufferedamountlow?.({});
		await until(() => row(id)?.status === 'verifying');
		expect(channel.bytes()).toBe(200_000);
	});

	test('ends when the other person says no, on all their devices', async () => {
		const id = await offered(file('hello'));
		await answer(id, { type: 'declined' });
		expect(row(id)).toMatchObject({ status: 'cancelled', note: { key: 'transfer.why_declined', values: { name: 'kai' } } });
		expect(words()).toEqual([['user-2', 'settled']]);
	});

	test('taken back before an answer is told to the other side', async () => {
		const id = await offered(file('hello'));
		cancelTransfer(id);
		expect(row(id)?.status).toBe('cancelled');
		expect(words()).toEqual([['user-2', 'withdrawn']]);
		// Their yes was already on its way: they hear it again instead of waiting for a connection.
		await answer(id, { type: 'answer', sdp: 'his answer' });
		expect(words()).toEqual([['user-2', 'withdrawn'], ['user-2', 'withdrawn']]);
	});

	test('does not wait for ever: ten minutes for an answer, 45 seconds for a connection', async () => {
		const unanswered = await offered(file('hello'));
		const unreachable = await offered(file('hello'));
		jest.useFakeTimers();
		const late = await (async () => { cancelTransfer(unanswered); cancelTransfer(unreachable); return [send(file('hello')), send(file('hello'))]; })();
		for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();
		for (const pc of FakePeer.made.slice(-2)) pc.gathered();
		const [first, second] = await Promise.all(late);
		await answer(second, { type: 'answer', sdp: 'his answer' });
		jest.advanceTimersByTime(46_000);
		expect(row(second)).toMatchObject({ status: 'failed', note: { key: 'direct_dm.problem.connect_failed' } });
		expect(row(first)?.status).toBe('requesting');
		jest.advanceTimersByTime(10 * 60_000);
		expect(filed(first)).toMatchObject({ status: 'failed', note: { key: 'transfer.why_no_answer' } });
		expect(words().at(-1)).toEqual(['user-2', 'withdrawn']);
	});

	test('the server does not pass on ends at once, in the language of the app', async () => {
		const id = await offered(file('hello'));
		handleP2PRefused({ transferId: id });
		expect(row(id)).toMatchObject({ status: 'failed', note: { key: 'transfer.why_refused', values: { name: 'kai' } } });
	});

	test('listens only to the person it is for', async () => {
		const id = await offered(file('hello'));
		await answer(id, { type: 'declined' }, 'user-3');
		await answer(id, { type: 'answer', sdp: 'not his' }, 'user-3');
		handleP2PIceCandidate({ transferId: id, senderId: 'user-3', candidate: { candidate: 'not his' } });
		expect(row(id)?.status).toBe('requesting');
		expect(peer().remoteDescription).toBeNull();
		await answer(id, { type: 'answer', sdp: 'his answer' });
		expect(peer().remoteDescription).toMatchObject({ sdp: 'his answer' });
		expect(peer().candidates).toEqual([]);
	});

	test('sent again is a new one with the same file, and the old row does not come back for it', async () => {
		jest.useFakeTimers();
		const going = send(file('hello'));
		for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();
		peer().gathered();
		const id = await going;
		await answer(id, { type: 'declined' });
		restartTransfer(id);
		for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();
		peer().gathered();
		for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();
		expect(offers().map((sent) => sent.fileName)).toEqual(['plan.txt', 'plan.txt']);
		expect(offers()[1].transferId).not.toBe(id);
		expect(get(transferHistory)).toEqual([]);
		jest.advanceTimersByTime(11_000);
		expect(get(activeTransfers).map((transfer) => [transfer.id, transfer.status])).toEqual([[offers()[1].transferId, 'requesting']]);
	});
});

describe('a file that comes straight from another device', () => {
	test('offered twice is one offer, and my own coming back is none', async () => {
		offer('twice');
		offer('twice');
		expect(listed()).toEqual(['plan.txt']);
		const id = await offered(file('hello', 'mine.txt'));
		offer(id, { fileName: 'mine.txt', senderId: 'user-1' });
		expect(listed()).toEqual(['plan.txt']);
	});

	test('is refused in words the other side hears', () => {
		offer('no');
		reject('no');
		expect(listed()).toEqual([]);
		expect(words()).toEqual([['user-2', 'declined']]);
	});

	test('answered on another device goes from this one; taken back, it is said', async () => {
		offer('elsewhere');
		await answer('elsewhere', { type: 'settled', by: 'phone' });
		expect(listed()).toEqual([]);
		expect(filed('elsewhere')).toBeUndefined();
		offer('back');
		await answer('back', { type: 'withdrawn' }, 'user-3');
		expect(listed()).toEqual(['plan.txt']);
		await answer('back', { type: 'withdrawn' });
		expect(listed()).toEqual([]);
		expect(filed('back')).toMatchObject({ status: 'cancelled', note: { key: 'transfer.why_withdrawn', values: { name: 'kai' } } });
	});

	test('is answered once every way to reach this device is known; ways of the other side that come early are kept', async () => {
		offer('ways');
		handleP2PIceCandidate({ transferId: 'ways', senderId: KAI.id, candidate: { candidate: 'a late way' } });
		const accepted = accept('ways');
		await settled();
		expect(peer().candidates).toMatchObject([{ candidate: 'a late way' }]);
		expect(words()).toEqual([]);
		peer().gathered();
		await accepted;
		expect(words()).toEqual([['user-2', 'answer']]);
	});

	test('has the name and the size that were offered, and nothing beyond', async () => {
		const { channel } = await receiving('whole');
		channel.receive(bytes('hello'));
		channel.receive({ type: 'file-complete' });
		await settled();
		expect(saved.map(({ name }) => name)).toEqual(['plan.txt']);
		expect(await saved[0].text).toBe('hello');
		expect(channel.words().at(-1)).toMatchObject({ action: 'received' });
		expect(row('whole')).toMatchObject({ status: 'complete', fileSize: 5 });

		const { channel: greedy } = await receiving('more');
		greedy.receive(bytes('hello, and more'));
		expect(row('more')).toMatchObject({ status: 'failed', note: { key: 'transfer.why_not_whole' } });
		const { channel: short } = await receiving('less');
		short.receive(bytes('hel'));
		short.receive({ type: 'file-complete' });
		await settled();
		expect(row('less')).toMatchObject({ status: 'failed', note: { key: 'transfer.why_not_whole' } });
		expect(short.words().at(-1)).toMatchObject({ action: 'broken' });
		expect(saved).toHaveLength(1);
	});

	test('without a name gets it once the devices are connected', async () => {
		offer('quiet', { fileName: 'file' });
		expect(listed()).toEqual(['']);
		const accepted = accept('quiet');
		await settled();
		peer().gathered();
		await accepted;
		const channel = peer().arrive();
		channel.receive({ type: 'file-meta', fileName: 'se/cret\u202e plan.txt', fileSize: 5 });
		expect(row('quiet')?.fileName).toBe('se_cret_ plan.txt');
	});

	test('stays complete when the other side closes the connection afterwards', async () => {
		const { pc, channel } = await receiving('closed');
		channel.receive(bytes('hello'));
		channel.receive({ type: 'file-complete' });
		await settled();
		expect(row('closed')?.status).toBe('complete');
		channel.onerror?.({});
		channel.drop();
		pc.state('failed');
		expect(row('closed')?.status).toBe('complete');
		expect(filed('closed')?.status).toBe('complete');
	});

	test('survives a short gap in the line, and says so when the line is gone', async () => {
		const { pc, channel } = await receiving('gap');
		channel.receive(bytes('he'));
		pc.state('disconnected');
		expect(row('gap')?.status).toBe('transferring');
		pc.state('connected');
		channel.receive(bytes('llo'));
		channel.receive({ type: 'file-complete' });
		await settled();
		expect(await saved[0]?.text).toBe('hello');

		const lost = await receiving('lost');
		lost.channel.receive(bytes('he'));
		lost.channel.drop();
		expect(row('lost')).toMatchObject({ status: 'failed', note: { key: 'transfer.why_lost', values: { name: 'kai' } } });
	});

	test('that the app could not save is not called complete', async () => {
		saving = 'error';
		const { channel } = await receiving('unsaved');
		channel.receive(bytes('hello'));
		channel.receive({ type: 'file-complete' });
		await settled();
		expect(row('unsaved')).toMatchObject({ status: 'failed', note: { key: 'transfer.why_not_saved' } });
	});
});

test('signing out stops what runs and leaves no names behind', async () => {
	const { pc, channel } = await sending(file('x'.repeat(100)));
	offer('waiting');
	clearAuthSession();
	expect([get(activeTransfers), get(incomingFileOffers), get(transferHistory)]).toEqual([[], [], []]);
	expect(channel.words().at(-1)).toMatchObject({ action: 'cancel' });
	channel.drop();
	expect(pc.connectionState).toBe('closed');
	expect(get(transferHistory)).toEqual([]);
});
