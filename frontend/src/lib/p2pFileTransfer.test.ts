import { afterEach, beforeEach, describe, expect, jest, mock, setSystemTime, test } from 'bun:test';
import { get } from 'svelte/store';
import { FakePeer, installFakeLine, settled, type FakeChannel } from '../../test/fakeDataLine';

mock.module('$app/environment', () => ({ browser: false, dev: false, building: false }));
/** What this device was asked to save, and what becomes of it there. While that is a promise, the save window stands open. */
const saved: { name: string; text: Promise<string> }[] = [];
let saving: string | Promise<string> = 'download-requested';
mock.module('./workspaces/fileExport', () => ({
	saveToComputer: async (name: string, blob: Blob) => {
		saved.push({ name, text: blob.text() });
		return saving;
	}
}));
/** The Android app has a share sheet instead. */
let android = false;
const shared: string[] = [];
mock.module('./share/androidShare', () => ({ isAndroidApp: () => android, openAndroidShareSheet: async ({ files }: { files: File[] }) => void shared.push(...files.map(({ name, size }) => `${name} ${size}`)) }));
/** What the server has to help two devices find each other. */
const STUN = [{ urls: 'stun:home.example' }];
let help = STUN;
mock.module('./turnConfig', () => ({ buildRTCConfig: () => ({ iceServers: help }), getStunServers: () => help, getTurnConfig: () => null, prefetchTurnCredentials: async () => {} }));
/** What becomes of a picked photo before it goes (privacy/photoPlace.ts). */
let look = async (picked: File): Promise<File> => picked;
mock.module('./privacy/photoPlace', () => ({ withoutPlace: (picked: File) => look(picked) }));
installFakeLine();

(await import('$lib/i18n')).initI18n();
const { clearAuthSession } = await import('./authSession');
const { connected, socket } = await import('./socketConnectionState');
const { currentUser, users } = await import('./presenceIdentity');
const { activeTransfers, incomingFileOffers, sameNetworkOnly, transferHistory } = await import('./fileTransfers');
const { stubStrip } = await import('./layoutStoreStates');
const { getServerUrl } = await import('./serverUrl');
const { expressionScope } = await import('./stickers/preferences');
const { toasts } = await import('./toast');
const { changeTransferSettings } = await import('./transferSettings');
const transport = await import('./p2pFileTransfer');
const { cancelTransfer, handleP2PAnswer, handleP2PIceCandidate, handleP2PIncomingOffer, handleP2PRefused, pauseTransfer, restartTransfer, resumeTransfer } = transport;

const KAI = { id: 'user-2', name: 'kai' };
const HOME = getServerUrl();
const MIRA = { id: 'socket-1', dbUserId: 1, username: 'mira' } as never;
const kaiIsHere = () => users.set([{ id: 'socket-2', dbUserId: 2, username: 'kai', status: 'active' } as never]);
const send = (file: File, options?: { nameless?: boolean }) => transport.sendFileP2P(KAI, file, options);
const accept = (id: string) => transport.acceptFileTransfer(id);
const reject = (id: string) => transport.rejectFileTransfer(id);
/** What this person chose; the rest is as it comes. */
const choose = (change: Parameters<typeof changeTransferSettings>[0] = {}) => changeTransferSettings({ askEveryTime: true, autoAcceptTrusted: false, autoAcceptUsers: [], maxSimultaneousDownloads: 3, maxSimultaneousUploads: 3, ...change });

/** What this device said to the server. */
let said: { event: string; data: any }[] = [];
/** A line to the server. What comes back gives the server's first word on it: it knows this device and tells who is there. */
function newLine(): () => void {
	const heard = new Map<string, () => void>();
	socket.set({
		id: 'socket-1',
		connected: true,
		emit: (event: string, data: any) => void said.push({ event, data }),
		on: (event: string, run: () => void) => void heard.set(event, run)
	});
	return () => {
		kaiIsHere();
		heard.get('init')?.();
	};
}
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
/** Lets things run on while the clock stands still. */
async function turns(): Promise<void> {
	for (let turn = 0; turn < 40; turn += 1) await Promise.resolve();
}

/** kai offers a file. */
function offer(id: string, change: Partial<{ fileName: string; fileSize: number; senderId: string; senderUsername: string; offer: RTCSessionDescriptionInit }> = {}): void {
	handleP2PIncomingOffer({ transferId: id, senderId: KAI.id, senderUsername: KAI.name, fileName: 'plan.txt', fileSize: 5, offer: { type: 'offer', sdp: 'their offer' }, ...change });
}
const answer = (id: string, content: object, senderId = KAI.id) => handleP2PAnswer({ transferId: id, senderId, answer: content as RTCSessionDescriptionInit });

/** An offer that is on its way to kai: nobody has answered yet. */
async function offered(what: File, options?: { nameless?: boolean }, runOn: () => Promise<void> = settled): Promise<string> {
	const going = send(what, options);
	await runOn();
	peer().gathered();
	return going;
}
const READY = { type: 'transfer-control', action: 'ready' };
const RECEIVED = { type: 'transfer-control', action: 'received' };
/** kai said yes, the two devices are connected, and his has room for it. */
async function sending(what: File, options?: { nameless?: boolean }): Promise<{ id: string; pc: FakePeer; channel: FakeChannel }> {
	const id = await offered(what, options);
	const pc = peer();
	await answer(id, { type: 'answer', sdp: 'his answer', by: 'phone' });
	pc.channel!.open();
	pc.channel!.receive(READY);
	return { id, pc, channel: pc.channel! };
}
/** An offer from kai, accepted here, with his channel open. He starts when this device has room for it. */
async function receiving(id: string, change: Parameters<typeof offer>[1] = {}): Promise<{ pc: FakePeer; channel: FakeChannel }> {
	offer(id, change);
	const accepted = accept(id);
	await settled();
	const pc = peer();
	pc.gathered();
	await accepted;
	const channel = pc.arrive();
	if (channel.words().at(-1)?.action === 'ready') channel.receive({ type: 'file-meta', fileName: 'other.txt', fileSize: 999 });
	return { pc, channel };
}

/** All of a file from kai is here. */
async function received(id: string, change: Parameters<typeof offer>[1] = {}): Promise<FakeChannel> {
	const { channel } = await receiving(id, change);
	channel.receive(bytes('hello'));
	channel.receive({ type: 'file-complete' });
	await settled();
	return channel;
}
/** The line on the screen, or the one that comes when the last has gone: what it says and what can be pressed. */
const shown = () => { const { current, queued } = toasts.snapshot(); return [current, ...queued].find((item) => item && !item.leaving); };
const line = () => [shown()?.message, shown()?.action];

beforeEach(() => {
	FakePeer.reset();
	said = [];
	saved.length = shared.length = 0;
	saving = 'download-requested';
	android = false;
	help = STUN;
	toasts.clear();
	stubStrip.set(['users', 'dms']);
	activeTransfers.set([]);
	transferHistory.set([]);
	incomingFileOffers.set([]);
	newLine();
	connected.set(true);
	kaiIsHere();
	currentUser.set(MIRA);
	choose();
});
afterEach(() => {
	// Nothing of one test is still on its way in the next.
	clearAuthSession(HOME);
	look = async (picked) => picked;
	jest.useRealTimers();
});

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
		expect(channel.words()[1]).toMatchObject({ type: 'file-meta', fileName: 'secret plan.txt' });
	});

	test('is complete when the other side has it all, not when it has left', async () => {
		const { id, pc, channel } = await sending(file('hello'));
		await until(() => channel.words().some((word) => word.type === 'file-complete'));
		expect(channel.bytes()).toBe(5);
		expect(row(id)?.status).toBe('verifying');
		channel.receive(RECEIVED);
		expect(row(id)?.status).toBe('complete');
		expect(filed(id)?.status).toBe('complete');
		expect(pc.connectionState).toBe('closed');
	});

	test('may be empty', async () => {
		const { id, channel } = await sending(file(''));
		await until(() => channel.words().length > 2);
		expect(channel.words().map((word) => word.type)).toEqual(['transfer-control', 'file-meta', 'file-complete']);
		channel.receive(RECEIVED);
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
		channel.receive(READY);
		await settled();
		await settled();
		expect(channel.bytes()).toBe(0);
		channel.bufferedAmount = 0;
		channel.onbufferedamountlow?.({});
		await until(() => row(id)?.status === 'verifying');
		expect(channel.bytes()).toBe(200_000);
	});

	test('ends and says so when the line takes nothing more, though it calls itself open', async () => {
		const id = await offered(file('hello'));
		const channel = peer().channel!;
		await answer(id, { type: 'answer', sdp: 'his answer' });
		channel.open();
		channel.send = () => { throw new Error('OperationError'); };
		channel.receive(READY);
		await until(() => row(id)?.status === 'failed');
		expect(row(id)).toMatchObject({ status: 'failed', note: { key: 'transfer.why_lost' } });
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
		jest.useFakeTimers();
		const first = await offered(file('hello'), {}, turns);
		const second = await offered(file('hello'), {}, turns);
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
		const id = await offered(file('hello'), {}, turns);
		await answer(id, { type: 'declined' });
		restartTransfer(id);
		await turns();
		peer().gathered();
		await turns();
		expect(offers().map((sent) => sent.fileName)).toEqual(['plan.txt', 'plan.txt']);
		expect(offers()[1].transferId).not.toBe(id);
		expect(get(transferHistory)).toEqual([]);
		jest.advanceTimersByTime(11_000);
		expect(get(activeTransfers).map((transfer) => [transfer.id, transfer.status])).toEqual([[offers()[1].transferId, 'requesting']]);
	});
});

describe('a file that says where it was taken', () => {
	test('goes without that, and so does the next try', async () => {
		const looked: string[] = [];
		look = async (picked) => { looked.push(await picked.text()); return file('sea', picked.name); };
		const id = await offered(file('sea, and where', 'boat.jpg'));
		await answer(id, { type: 'declined' });
		restartTransfer(id);
		await settled();
		peer().gathered();
		await settled();
		// The picked one is looked at again: the choice can be another one by then.
		expect([looked, offers().map(({ fileName, fileSize }) => [fileName, fileSize])]).toEqual([['sea, and where', 'sea, and where'], [['boat.jpg', 3], ['boat.jpg', 3]]]);
	});

	test('stays here when they are asked about it and choose that; one picked along with it is asked about after it', async () => {
		const asked: string[] = [], answers: ((yes: boolean) => void)[] = [];
		look = (picked) => new Promise((go, stay) => { asked.push(picked.name); answers.push((yes) => (yes ? go(picked) : stay(new Error('not sent')))); });
		void send(file('one', 'one.mp4'));
		void send(file('two', 'two.mp4'));
		await settled();
		expect([asked, get(activeTransfers)]).toEqual([['one.mp4'], []]);
		answers[0](false);
		await settled();
		expect([asked, get(activeTransfers)]).toEqual([['one.mp4', 'two.mp4'], []]);
		answers[1](true);
		await settled();
		expect(get(activeTransfers).map(({ fileName }) => fileName)).toEqual(['two.mp4']);
	});

	test('goes nowhere when somebody else is signed in by the time they answer, and that person is asked about none that still waits', async () => {
		const asked: string[] = [];
		let done = () => {};
		look = (picked) => new Promise((go) => { asked.push(picked.name); done = () => go(picked); });
		const going = [send(file('hello', 'hello.mp4')), send(file('and this', 'this.mp4'))];
		await settled();
		currentUser.set({ id: 'socket-9', dbUserId: 9, username: 'tomo' } as never);
		done();
		await Promise.all(going);
		expect([asked, get(activeTransfers), said]).toEqual([['hello.mp4'], [], []]);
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

	test('is left to the main window where this is only a panel in a window of its own', () => {
		Object.assign(globalThis, { window: { location: { pathname: '/detached' } } });
		try {
			offer('small');
		} finally {
			Reflect.deleteProperty(globalThis, 'window');
		}
		expect(listed()).toEqual([]);
		offer('main');
		expect(listed()).toEqual(['plan.txt']);
	});

	test('is refused in words the other side hears', () => {
		offer('no');
		reject('no');
		expect(listed()).toEqual([]);
		expect(words()).toEqual([['user-2', 'declined']]);
		// One that came before this device knew who it is, right after a start.
		currentUser.set(null);
		offer('early');
		currentUser.set(MIRA);
		reject('early');
		expect(words()).toEqual([['user-2', 'declined'], ['user-2', 'declined']]);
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
		offer('ways', { senderUsername: 'User' });
		expect(get(incomingFileOffers)[0].person.name).toBe('kai');
		const accepted = accept('ways');
		await settled();
		expect(peer().candidates).toMatchObject([{ candidate: 'a late way' }]);
		expect(words()).toEqual([]);
		peer().gathered();
		await accepted;
		expect(words()).toEqual([['user-2', 'answer']]);
		// Offered again after a yes: the yes got lost.
		offer('ways');
		expect(words()).toEqual([['user-2', 'answer'], ['user-2', 'answer']]);
		expect(listed()).toEqual([]);
	});

	test('is answered on the line once a word has come from there: said too early, one can get lost', async () => {
		const { channel } = await receiving('first word');
		expect(channel.words()).toMatchObject([{ action: 'ready' }]);
		offer('changed my mind');
		const accepted = accept('changed my mind');
		await settled();
		peer().gathered();
		await accepted;
		peer().arrive(false);
		cancelTransfer('changed my mind');
		expect(words().at(-1)).toEqual(['user-2', 'declined']);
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
});

describe('a file that has arrived', () => {
	test('stays in its row, because a browser may have asked and got a no; once it is on the disk it goes', async () => {
		await received('kept');
		expect(row('kept')?.status).toBe('complete');
		expect(filed('kept')?.kept?.size).toBe(5);
		saving = 'error';
		transport.saveTransfer('kept');
		await settled();
		// It may well have worked the first time, so it stays complete.
		expect([filed('kept')?.status, ...line()]).toEqual(['complete', 'plan.txt: It arrived, but this device could not save it.', undefined]);
		saving = 'saved';
		transport.saveTransfer('kept');
		await settled();
		expect(await Promise.all(saved.map(({ text }) => text))).toEqual(['hello', 'hello', 'hello']);
		expect([get(transferHistory).length, filed('kept')?.status, filed('kept')?.kept]).toEqual([1, 'complete', undefined]);
	});

	test.each(['error', 'uncertain'])('is not called complete when saving it ended in "%s", and Save tries again', async (what) => {
		saving = what;
		const channel = await received('stuck');
		// The sender has done their part, whatever becomes of it here.
		expect(channel.words().at(-1)).toMatchObject({ action: 'received' });
		expect(row('stuck')).toMatchObject({ status: 'failed', note: { key: 'transfer.why_not_saved' } });
		expect([row('stuck')?.kept?.size, filed('stuck')]).toEqual([5, undefined]);
		saving = 'download-requested';
		transport.saveTransfer('stuck');
		await settled();
		expect([row('stuck')?.status, row('stuck')?.note, filed('stuck')?.status]).toEqual(['complete', undefined, 'complete']);
	});

	test('whose save window was closed is still here, and the line that says so can save it', async () => {
		saving = 'cancelled';
		await received('closed window');
		expect(row('closed window')).toMatchObject({ status: 'unsaved', note: { key: 'transfer.not_saved_yet' } });
		expect(line()).toEqual(["plan.txt: It's here, but not saved yet. It's gone when you close Wabi.", 'Save']);
		saving = 'saved';
		toasts.act(shown()!.id);
		await settled();
		expect([saved.length, row('closed window')?.status, row('closed window')?.kept]).toEqual([2, 'complete', undefined]);
		// Saved from its row, the line about it goes too.
		saving = 'cancelled';
		await received('another');
		saving = 'saved';
		transport.saveTransfer('another');
		await settled();
		expect([row('another')?.status, shown()]).toEqual(['complete', undefined]);
	});

	test('waits until the save window of the one before is closed: the app has only one', async () => {
		let close = (_: string): void => {};
		saving = new Promise((done) => { close = done; });
		const channels = [await received('first'), await received('second'), await received('third')];
		expect(saved).toHaveLength(1);
		expect(['first', 'second', 'third'].map((id) => row(id)?.status)).toEqual(['saving', 'saving', 'saving']);
		expect(channels.map((channel) => channel.words().at(-1).action)).toEqual(['received', 'received', 'received']);
		// One that is taken away meanwhile is not asked about any more.
		cancelTransfer('second');
		close('saved');
		await until(() => row('third')?.status === 'complete');
		expect([saved.length, row('first')?.status, row('second'), row('third')?.status]).toEqual([2, 'complete', undefined, 'complete']);
	});

	test('in the Android app nothing opens by itself, and Save opens the share sheet', async () => {
		android = true;
		await received('phone');
		expect(saved).toEqual([]);
		expect(row('phone')).toMatchObject({ status: 'unsaved', note: { key: 'transfer.not_saved_yet' } });
		expect(line()[1]).toBe('Save');
		transport.saveTransfer('phone');
		await settled();
		expect([shared, saved.length, row('phone')?.status, filed('phone')?.kept?.size]).toEqual([['plan.txt 5'], 0, 'complete', 5]);
	});

	test('above a gigabyte the oldest make room, but never one that nobody has saved', async () => {
		const big = (id: string, megabytes: number, status: 'complete' | 'unsaved') => ({
			id, fileName: `${id}.zip`, fileSize: 1, transferredBytes: 1, person: KAI, direction: 'receive' as const, progress: 1, totalChunks: 1, completedChunks: 1,
			status, kept: Object.defineProperty(file('x'), 'size', { value: megabytes * 1024 * 1024 })
		});
		transferHistory.set([{ transfer: big('newer', 300, 'complete'), completedAt: 2 }, { transfer: big('older', 600, 'complete'), completedAt: 1 }]);
		activeTransfers.set([big('never saved', 600, 'unsaved')]);
		await received('last');
		expect(['last', 'newer', 'older'].map((id) => Boolean(filed(id)?.kept))).toEqual([true, true, false]);
		expect(row('never saved')?.kept).toBeDefined();
	});

	test('goes with its row, and its number is not taken over by another offer before that', async () => {
		saving = 'cancelled';
		await received('mine now');
		offer('mine now', { fileName: 'other.txt' });
		expect([listed(), row('mine now')?.kept?.size]).toEqual([[], 5]);
		transport.removeTransfer('mine now');
		expect([row('mine now'), shown()]).toEqual([undefined, undefined]);
	});
});

describe('more than a person can look at', () => {
	test('fifty offers from one person and a hundred in all are listed, and the others are refused', () => {
		for (let number = 0; number < 55; number += 1) offer(`from kai ${number}`);
		expect([listed().length, words().length]).toEqual([50, 5]);
		expect(words()[0]).toEqual(['user-2', 'declined']);
		for (let number = 0; number < 55; number += 1) offer(`from lena ${number}`, { senderId: 'user-3', senderUsername: 'lena' });
		expect(listed()).toHaveLength(100);
		offer('from tom', { senderId: 'user-4', senderUsername: 'tom' });
		expect([listed().length, words().at(-1)]).toEqual([100, ['user-4', 'declined']]);
		// That was not a no of this person: once there is room, the same offer is listed.
		reject('from kai 0');
		offer('from tom', { senderId: 'user-4', senderUsername: 'tom' });
		expect(get(incomingFileOffers).at(-1)?.id).toBe('from tom');
	});

	test('an offer is as long as it has to be: names are cut, and what no browser says is dropped', () => {
		offer('endless', { offer: { type: 'offer', sdp: 'x'.repeat(64 * 1024 + 1) } });
		offer('empty', { offer: {} as RTCSessionDescriptionInit });
		expect(listed()).toEqual([]);
		offer('long', { fileName: `${'n'.repeat(400)}.txt` });
		expect([listed()[0].length, listed()[0].endsWith('n.txt')]).toEqual([255, true]);
	});

	test('of the ways to reach somebody only so many wait, and none longer than one ever is', async () => {
		const ways = (id: string) => { for (let number = 0; number < 60; number += 1) handleP2PIceCandidate({ transferId: id, senderId: KAI.id, candidate: { candidate: number ? `way ${number}` : 'x'.repeat(5_000) } }); };
		offer('theirs');
		ways('theirs');
		const { late } = get(incomingFileOffers)[0];
		expect([late.length, late[0].candidate]).toEqual([50, 'way 1']);
		const id = await offered(file('hello'));
		ways(id);
		await answer(id, { type: 'answer', sdp: 'his answer' });
		expect([peer().candidates.length, (peer().candidates as RTCIceCandidateInit[])[0].candidate]).toEqual([50, 'way 1']);
	});

	test('empty pieces are nothing', async () => {
		const { channel } = await receiving('hollow');
		let drawn = -1;
		const stop = activeTransfers.subscribe(() => { drawn += 1; });
		for (let number = 0; number < 300; number += 1) channel.receive(new ArrayBuffer(0));
		stop();
		expect(drawn).toBe(0);
		expect(row('hollow')?.status).toBe('transferring');
	});
});

describe('what somebody chose about direct files', () => {
	const lena = { senderId: 'user-3', senderUsername: 'lena' };
	const asked = () => get(incomingFileOffers).map(({ id }) => id);
	const lines = () => { const { current, queued } = toasts.snapshot(); return [current, ...queued].map((line) => line?.message); };

	test('from the people on their list a file comes without a question, and they read that it does', async () => {
		choose({ autoAcceptTrusted: true, autoAcceptUsers: [KAI.id] });
		toasts.clear();
		offer('theirs');
		offer('somebody else', lena);
		expect(asked()).toEqual(['somebody else']);
		expect(lines()).toEqual(['kai is sending you a file (5 B).', 'lena wants to send you a file (5 B).']);
		await settled();
		peer().gathered();
		await settled();
		expect(words()).toEqual([['user-2', 'answer']]);
		choose({ askEveryTime: false });
		offer('from anybody', lena);
		expect(asked()).toEqual(['somebody else']);
	});

	test('one above 500 MB always comes with a question', () => {
		choose({ askEveryTime: false });
		offer('huge', { fileSize: 500 * 1024 * 1024 + 1 });
		expect(asked()).toEqual(['huge']);
		expect(line()).toEqual(['kai wants to send you a file (500.0 MB).', 'Show']);
	});

	test('what cannot be accepted right now is asked as usual', () => {
		choose({ askEveryTime: false });
		const { RTCPeerConnection } = globalThis;
		Reflect.deleteProperty(globalThis, 'RTCPeerConnection');
		offer('later');
		Object.assign(globalThis, { RTCPeerConnection });
		expect(asked()).toEqual(['later']);
	});

	test('only so many leave at once; the next one goes on by itself', async () => {
		choose({ maxSimultaneousUploads: 1 });
		const first = await sending(file('hello'));
		const second = await sending(file('hello'));
		await until(() => row(first.id)?.status === 'verifying');
		expect(second.channel.words()).toMatchObject([{ action: 'here' }, { action: 'wait' }]);
		expect(row(second.id)?.status).toBe('pending');
		first.channel.receive(RECEIVED);
		await until(() => row(second.id)?.status === 'verifying');
		expect(second.channel.bytes()).toBe(5);
	});

	test('only so many arrive at once; a pause makes room, and so does a higher number', async () => {
		choose({ maxSimultaneousDownloads: 1 });
		const all = [await receiving('one'), await receiving('two'), await receiving('three')];
		const last = () => all.map(({ channel }) => channel.words().at(-1).action);
		expect(last()).toEqual(['ready', 'wait', 'wait']);
		expect(['one', 'two', 'three'].map((id) => row(id)?.status)).toEqual(['transferring', 'pending', 'pending']);
		pauseTransfer('one');
		expect(last()).toEqual(['pause', 'ready', 'wait']);
		// Going on is not waiting again.
		resumeTransfer('one');
		expect(row('one')?.status).toBe('transferring');
		choose({ maxSimultaneousDownloads: 3 });
		expect(last()).toEqual(['resume', 'ready', 'ready']);
	});

	test('the one that waits its turn may wait long; a device that connects and says nothing may not', async () => {
		jest.useFakeTimers();
		choose({ maxSimultaneousDownloads: 1 });
		for (const id of ['first', 'second']) {
			offer(id);
			void accept(id);
			await turns();
			peer().gathered();
			await turns();
			const channel = peer().arrive();
			if (id === 'first') channel.receive({ type: 'file-meta', fileName: 'plan.txt', fileSize: 5 });
		}
		const silent = await offered(file('hello'), {}, turns);
		await answer(silent, { type: 'answer', sdp: 'his answer' });
		peer().channel!.open();
		jest.advanceTimersByTime(46_000);
		expect([row('first')?.status, row('second')?.status]).toEqual(['transferring', 'pending']);
		expect(row(silent)).toMatchObject({ status: 'failed', note: { key: 'direct_dm.problem.connect_failed' } });
	});
});

describe('somebody who goes away while an offer waits', () => {
	test('hears it again when they come back, and has left after half a minute', async () => {
		const id = await offered(file('hello'));
		jest.useFakeTimers();
		users.set([]);
		jest.advanceTimersByTime(20_000);
		kaiIsHere();
		expect(offers().map((sent) => [sent.transferId, sent.offer.sdp])).toEqual([[id, 'my offer'], [id, 'my offer']]);
		jest.advanceTimersByTime(60_000);
		expect(row(id)?.status).toBe('requesting');
		users.set([]);
		jest.advanceTimersByTime(31_000);
		expect(filed(id)).toMatchObject({ status: 'failed', note: { key: 'transfer.why_offline', values: { name: 'kai' } } });
		expect(words()).toEqual([['user-2', 'withdrawn']]);
	});

	test('hears that this device took them for gone, and is not told "no"', () => {
		jest.useFakeTimers();
		offer('gone');
		users.set([]);
		jest.advanceTimersByTime(31_000);
		expect(words()).toEqual([['user-2', 'unreachable']]);
		// One who is invisible looks gone from the start, and has the ten minutes.
		offer('hidden');
		jest.advanceTimersByTime(60_000);
		expect(get(incomingFileOffers).map(({ id }) => id)).toEqual(['hidden']);
		// They were there after all, and say it once more.
		offer('gone');
		expect(get(incomingFileOffers).map(({ id }) => id)).toEqual(['hidden', 'gone']);
		expect(filed('gone')).toBeUndefined();
	});

	test('or was not there in the first place, is not waited for either', async () => {
		jest.useFakeTimers();
		users.set([]);
		const id = await offered(file('hello'), {}, turns);
		jest.advanceTimersByTime(31_000);
		expect(filed(id)).toMatchObject({ status: 'failed', note: { key: 'transfer.why_offline', values: { name: 'kai' } } });
	});

	test('takes their offer along, unless they say it again', () => {
		jest.useFakeTimers();
		offer('gone');
		offer('again');
		users.set([]);
		kaiIsHere();
		offer('again');
		jest.advanceTimersByTime(31_000);
		expect(get(incomingFileOffers).map(({ id }) => id)).toEqual(['again']);
		expect(filed('gone')).toMatchObject({ status: 'cancelled', note: { key: 'transfer.why_offline' } });
		// Nobody waits longer than ten minutes for an answer, so after that it is over, heard or not.
		jest.advanceTimersByTime(9 * 60_000);
		expect(listed()).toHaveLength(1);
		jest.advanceTimersByTime(60_000);
		expect(listed()).toEqual([]);
		expect(filed('again')).toMatchObject({ status: 'cancelled', note: { key: 'transfer.why_withdrawn' } });
	});

	test('a gap in my own line is not theirs: my offer is said again once the server knows me, and a no stays a no', async () => {
		const id = await offered(file('hello'));
		connected.set(false);
		users.set([]);
		const known = newLine();
		connected.set(true);
		expect(offers()).toHaveLength(1);
		known();
		expect(offers().map((sent) => sent.transferId)).toEqual([id, id]);
		offer('refused');
		reject('refused');
		offer('refused');
		expect(listed()).toEqual([]);
		expect(words()).toEqual([['user-2', 'declined'], ['user-2', 'declined']]);
	});

	test('on another server nobody can answer any more; what is connected goes on', async () => {
		const running = await sending(file('hello'));
		const waiting = await offered(file('hello'));
		offer('listed');
		currentUser.set({ id: 'socket-9', dbUserId: 9, username: 'mira' } as never);
		expect(listed()).toEqual([]);
		expect(row(waiting)?.status).toBe('cancelled');
		await until(() => row(running.id)?.status === 'verifying');
		running.channel.receive(RECEIVED);
		expect(row(running.id)?.status).toBe('complete');
		cancelTransfer(waiting);
		expect(words()).toEqual([['user-2', 'settled']]);
		// Somebody else has that number here: the file is not for them.
		restartTransfer(waiting);
		await settled();
		expect(FakePeer.made).toHaveLength(2);
		currentUser.set(MIRA);
		restartTransfer(waiting);
		await settled();
		expect(FakePeer.made).toHaveLength(3);
	});
});

describe('two that wait for each other', () => {
	test('a yes and a no that may have got lost with my line are said again on the next one', async () => {
		offer('yes');
		const accepted = accept('yes');
		await settled();
		peer().gathered();
		await accepted;
		offer('no');
		reject('no');
		expect(words()).toEqual([['user-2', 'answer'], ['user-2', 'declined']]);
		said = [];
		newLine()();
		expect(words()).toEqual([['user-2', 'answer'], ['user-2', 'declined']]);
		// The two are connected, and he has heard the no.
		peer().arrive();
		await answer('no', { type: 'settled' });
		said = [];
		newLine()();
		expect(words()).toEqual([]);
	});

	test('a no is said again for as long as he may still wait for it', () => {
		offer('no');
		reject('no');
		said = [];
		try {
			setSystemTime(new Date(Date.now() + 9 * 60_000));
			newLine()();
			expect(words()).toEqual([['user-2', 'declined']]);
			setSystemTime(new Date(Date.now() + 2 * 60_000));
			newLine()();
			expect(words()).toEqual([['user-2', 'declined']]);
		} finally {
			setSystemTime();
		}
	});

	test('a yes that finds no line goes with the next one', async () => {
		offer('off');
		const accepted = accept('off');
		await settled();
		socket.set({ id: 'socket-1', connected: false, emit: () => {}, on: () => {} });
		peer().gathered();
		await accepted;
		expect(row('off')?.status).toBe('connecting');
		newLine()();
		expect(words()).toEqual([['user-2', 'answer']]);
	});

	test('when this device finds no way to him, he hears that and not "no"; offered again, it is asked again', async () => {
		jest.useFakeTimers();
		offer('far');
		void accept('far');
		await turns();
		peer().gathered();
		await turns();
		jest.advanceTimersByTime(46_000);
		expect(words()).toEqual([['user-2', 'answer'], ['user-2', 'unreachable']]);
		expect(row('far')).toMatchObject({ status: 'failed', note: { key: 'direct_dm.problem.connect_failed' } });
		offer('far');
		expect([listed(), row('far'), filed('far')]).toEqual([['plan.txt'], undefined, undefined]);
	});

	test('when his device finds no way to me, my row says that and not "no"', async () => {
		const id = await offered(file('hello'));
		await answer(id, { type: 'unreachable' });
		expect(row(id)).toMatchObject({ status: 'failed', note: { key: 'direct_dm.problem.connect_failed' } });
		// His other devices still have it on their list.
		expect(words()).toEqual([['user-2', 'settled']]);

		// The two have found each other meanwhile, or another device of his has it: it goes on.
		const running = await sending(file('hello'));
		await answer(running.id, { type: 'unreachable', by: 'phone' });
		const taken = await offered(file('hello'));
		await answer(taken, { type: 'answer', sdp: 'his answer', by: 'phone' });
		await answer(taken, { type: 'unreachable', by: 'laptop' });
		await until(() => row(running.id)?.status === 'verifying');
		expect([row(running.id)?.status, row(taken)?.status]).toEqual(['verifying', 'connecting']);
		await answer(taken, { type: 'unreachable', by: 'phone' });
		expect(row(taken)?.status).toBe('failed');
	});

	test('where the server has neither STUN nor a relay, both read that it only works in the same network', async () => {
		help = [];
		const id = await offered(file('hello'));
		await answer(id, { type: 'answer', sdp: 'his answer' });
		peer().state('failed');
		expect(row(id)).toMatchObject({ status: 'failed', note: { key: 'transfer.no_way_upload', values: { name: 'kai' } } });
		// His device took mine for gone, or could not start. Nobody has looked for a way yet, so it may well be the same network.
		const early = await offered(file('hello'));
		await answer(early, { type: 'unreachable' });
		expect(row(early)).toMatchObject({ status: 'failed', note: { key: 'direct_dm.problem.connect_failed' } });
		expect(get(expressionScope)).not.toBe('');
		expect(get(sameNetworkOnly)).toBe(get(expressionScope));
		offer('far');
		const accepted = accept('far');
		await settled();
		peer().gathered();
		await accepted;
		peer().state('failed');
		expect(row('far')).toMatchObject({ status: 'failed', note: { key: 'transfer.no_way', values: { name: 'kai' } } });
		help = STUN;
		await offered(file('hello'));
		expect(get(sameNetworkOnly)).toBe('');
	});
});

test('an offer takes its place on the rail, where it is found after its line is gone', () => {
	offer('one');
	offer('two');
	expect(get(stubStrip)).toEqual(['users', 'dms', 'transfers']);
});

test('signed out of is the server of this window, also when the line has hung up before', async () => {
	await received('on the disk');
	offer('waiting');
	socket.set(null);
	// Another window signs out of its own server.
	clearAuthSession('https://other.example');
	expect([get(activeTransfers).length, listed().length, get(transferHistory).length]).toEqual([1, 1, 1]);
	clearAuthSession(HOME);
	expect([get(activeTransfers), get(incomingFileOffers), get(transferHistory)]).toEqual([[], [], []]);
});

test('signing out stops what runs and leaves no names behind, but only here', async () => {
	await received('on the disk');
	const { pc, channel } = await sending(file('x'.repeat(100)));
	offer('waiting');
	// Another window signs out of another server, and that is heard in this one too.
	clearAuthSession('https://elsewhere.example');
	expect([get(activeTransfers).length, listed().length, get(transferHistory).length]).toEqual([2, 1, 1]);
	clearAuthSession(HOME);
	expect([get(activeTransfers), get(incomingFileOffers), get(transferHistory)]).toEqual([[], [], []]);
	expect(channel.words().at(-1)).toMatchObject({ action: 'cancel' });
	channel.drop();
	expect(pc.connectionState).toBe('closed');
	expect(get(transferHistory)).toEqual([]);
});
