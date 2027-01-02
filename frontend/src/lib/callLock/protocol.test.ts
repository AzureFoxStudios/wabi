// What exactly stands under a signature and under a lock, word for word. The app on the other side puts the same words together by
// itself: if one changes, two versions no longer understand each other, and if one is left out, something counts in a place that it
// was not made for.
import { describe, expect, test } from 'bun:test';
import { bigEndian, fromBase64, joined, toBase64, utf8, type Bytes } from './bytes';
import { descriptionText, handOver, helloFits, makeHello, takeOver } from './callKeys';
import { Arriving, ReceivingKey, sealPiece, type Piece, type Sender } from './callPieces';
import { newKeyPair, openFor, publicBytes } from './hpke';
import { frameKey, nextBaseKey, openFrame, readHeader, sealFrame } from './sframe';
import { device, SESSION, settled, spoken } from './testCall';

const text = (...words: unknown[]): Bytes => utf8(JSON.stringify(words));
const random = (): Bytes => crypto.getRandomValues(new Uint8Array(32));
async function person(user: string, id: string) {
	const identity = await device(id), pair = await newKeyPair();
	return { identity, pair, end: { user, hello: await makeHello(SESSION, user, identity, toBase64(await publicBytes(pair.publicKey))) } };
}

describe('what a device says about itself and hands over', () => {
	test('a hello', async () => {
		const { identity, end: { hello } } = await person('user-1', 'a'), { device: id, enc, sign, call, sig } = hello;
		expect([id, enc, sign]).toEqual(['a', identity.device.enc, identity.device.sign]);
		expect(await identity.verify(sign, JSON.stringify(['wabi-call-hello-v1', SESSION, 'user-1', 'a', enc, sign, call]), sig)).toBe(true);
		expect(await helloFits(SESSION, 'user-1', hello, identity)).toBe(true);
		for (const [session, user, one] of [['dm:user-1:user-3', 'user-1', hello], [SESSION, 'user-3', hello], [SESSION, 'user-1', { ...hello, enc: sign }]] as const) {
			expect(await helloFits(session, user, one, identity)).toBe(false);
		}
	});

	test('a key, for several devices at once', async () => {
		const [a, b, c] = [await person('user-1', 'a'), await person('user-2', 'b'), await person('user-3', 'c')], secret = random();
		const keys = await handOver(SESSION, a.end, [b.end, c.end], 16, secret, a.identity), { kid, for: list, sig } = keys;
		expect([kid, list.map(([id]) => id)]).toEqual([16, ['b', 'c']]);
		expect(await a.identity.verify(a.end.hello.sign, JSON.stringify(['wabi-call-keys-v1', SESSION, 'user-1', 'a', a.end.hello.call, 16, list]), sig)).toBe(true);
		for (const [at, one] of [b, c].entries()) {
			const info = text('wabi-call-key-v1', SESSION, 'user-1', 'a', a.end.hello.call, one.end.user, one.end.hello.device, one.end.hello.call, 16);
			expect(await openFor(one.pair, info, fromBase64(list[at][1])!, fromBase64(list[at][2])!)).toEqual(secret);
			expect(await takeOver(SESSION, a.end, one.end, one.pair, keys, a.identity)).toEqual(secret);
		}
		// Only with the signature of whoever hands it over: anybody can seal something for a device.
		const madeUp = await handOver(SESSION, a.end, [b.end], 16, secret, b.identity);
		expect(await takeOver(SESSION, a.end, b.end, b.pair, madeUp, a.identity)).toBeNull();
	});

	test('a key as it was made, or after a step, and nothing of another length', async () => {
		const [a, b] = [await person('user-1', 'a'), await person('user-2', 'b')];
		const taken = async (secret: Bytes) => takeOver(SESSION, a.end, b.end, b.pair, await handOver(SESSION, a.end, [b.end], 17, secret, a.identity), a.identity);
		for (const secret of [random(), await nextBaseKey(random())]) expect(await taken(secret)).toEqual(secret);
		for (const length of [0, 16, 31, 33, 65]) expect(await taken(new Uint8Array(length))).toBeNull();
	});

	test('a description of a connection', async () => {
		const { end } = await person('user-1', 'a'), description = { type: 'offer', sdp: 'v=0', more: { b: 1, a: [2, { d: 3, c: null }] } };
		expect(descriptionText(SESSION, end, 'call-offer', description, true)).toBe(JSON.stringify(['wabi-call-sdp-v1', SESSION, 'user-1', 'a', end.hello.call, 'call-offer', true,
			[['more', [['a', [2, [['c', null], ['d', 3]]]], ['b', 1]]], ['sdp', 'v=0'], ['type', 'offer']]]));
	});
});

describe('a piece', () => {
	const from: Sender = { session: SESSION, user: 'user-1', device: 'a' };
	const head = { sessionId: SESSION, kind: 'video', source: 'camera', seq: 7 };
	const frameOf = ({ payload, lock }: Piece) => fromBase64(typeof lock === 'string' ? lock : payload!)!;
	async function keys() {
		const secret = random();
		return { sending: { key: await frameKey(secret, 0, 'encrypt'), next: 0 }, opening: await frameKey(secret, 0, 'decrypt') };
	}
	/** What comes out at the other end, which thinks that it is from there. */
	async function opened(opening: Awaited<ReturnType<typeof frameKey>>, pieces: Piece[], sender = from): Promise<Piece[]> {
		const out: Piece[] = [], key = new ReceivingKey(opening), arriving = new Arriving(() => sender, () => key, (piece) => out.push(piece));
		for (const piece of pieces) arriving.came(piece);
		await settled();
		return out;
	}

	test('what is locked, and what the lock covers', async () => {
		const { sending, opening } = await keys(), words = { codec: 'vp8', width: 640 };
		const picture = await sealPiece({ ...head, payload: spoken('face'), at: 258, ...words }, from, sending, true);
		expect<Piece>({ ...picture, payload: '' }).toEqual({ ...head, payload: '', lock: 1 });
		const inside = JSON.stringify(words), first = frameOf(picture);
		expect(await openFrame(opening, readHeader(first)!, text('wabi-call-piece-v1', SESSION, 'user-1', 'a', 'video', 'camera', 7), first))
			.toEqual(joined(Uint8Array.of(1 | 2 | 4), bigEndian(258, 4), bigEndian(inside.length, 2), utf8(inside), utf8('face')));
		const only = await sealPiece({ sessionId: SESSION, kind: 'video', seq: 0, payload: '', ended: true, source: 'screen' }, from, sending), second = frameOf(only);
		expect<Piece>({ ...only, lock: '' }).toEqual({ sessionId: SESSION, kind: 'video', seq: 0, payload: '', ended: true, lock: '' });
		expect(await openFrame(opening, readHeader(second)!, text('wabi-call-piece-v1', SESSION, 'user-1', 'a', 'words', '', 0), second))
			.toEqual(joined(Uint8Array.of(2), bigEndian(19, 2), utf8('{"source":"screen"}')));
	});

	test('opens only as what it is: of this call, from this person and this device', async () => {
		const { sending, opening } = await keys(), piece = await sealPiece({ ...head, payload: spoken('face') }, from, sending);
		for (const other of [{ ...from, session: 'dm:user-1:user-3' }, { ...from, user: 'user-3' }, { ...from, device: 'b' }]) expect(await opened(opening, [piece], other)).toEqual([]);
		expect((await opened(opening, [piece])).map(({ payload }) => payload)).toEqual([spoken('face')]);
	});

	test('from a newer app, with something in it that this one does not know, it is left out', async () => {
		const { sending, opening } = await keys(), aad = text('wabi-call-piece-v1', SESSION, 'user-1', 'a', 'video', 'camera', 7);
		const newer = await Promise.all([8, 0].map(async (flags, number) => ({ ...head, lock: 1, payload: toBase64(await sealFrame(sending.key, number, aad, joined(Uint8Array.of(flags), utf8('face')))) })));
		expect((await opened(opening, newer)).map(({ payload }) => payload)).toEqual([spoken('face')]);
	});

	test('too old to know whether it has come before, it does not count', async () => {
		const key = new ReceivingKey((await keys()).opening);
		expect([0, 1024, 0, 1].map((counter) => key.takes(counter))).toEqual([true, true, false, true]); // the place of the first has another number now
	});

	test('the same one twice: it is heard where the first came, whichever is opened sooner', async () => {
		const { sending, opening } = await keys(), key = new ReceivingKey(opening), out: string[] = [], real = Object.getOwnPropertyDescriptor(crypto.subtle, 'decrypt')!;
		const [one, two] = await Promise.all([7, 8].map((seq) => sealPiece({ ...head, seq, payload: spoken(`${seq}`) }, from, sending)));
		const arriving = new Arriving(() => from, () => key, ({ payload }) => out.push(atob(payload!)));
		let opens = 0, now = () => {};
		const later = new Promise<void>((done) => { now = done; });
		Object.defineProperty(crypto.subtle, 'decrypt', { configurable: true, value: (...all: unknown[]) => (opens++ ? real.value(...all) : later.then(() => real.value(...all))) });
		for (const piece of [one, two, one]) arriving.came(piece);
		Object.defineProperty(crypto.subtle, 'decrypt', real);
		await settled();
		expect([opens, out]).toEqual([3, []]);
		now();
		await settled();
		expect(out).toEqual(['7', '8']);
		arriving.came(one);
		await settled();
		expect(out).toEqual(['7', '8']);
	});
});
