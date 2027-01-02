import { describe, expect, test } from 'bun:test';
import { handOver } from './callKeys';
import { Call, device, SESSION, settled, spoken, words, type Side } from './testCall';

const seen = ({ line }: Side) => line.sent.filter(({ event }) => event === 'wabidb-media').map(({ data }) => data);
const state = (side: Side) => side.lock.view.state;

/** The ring with its card, the answer with its card, and then both are in the call. */
async function locked(call = new Call(), ...devices: Parameters<Call['add']>[1][]) {
	const a = call.add(0, devices[0] ?? await device('a')), b = call.add(1, devices[1] ?? await device('b'));
	b.lock.met(await a.lock.card());
	b.lock.ready();
	a.lock.met(await b.lock.card());
	await settled();
	a.lock.ready();
	await settled();
	return { call, a, b };
}

describe('a call of two over the server', () => {
	test('is locked from the first word, and only the two can read it', async () => {
		const { a, b } = await locked();
		expect([state(a), state(b)]).toEqual(['locked', 'locked']);
		a.send({ seq: 0, payload: spoken('how to read it'), pieceMs: 120 });
		a.send({ seq: 7, payload: spoken('good morning'), at: 1234 });
		b.send({ kind: 'video', source: 'camera', seq: 3, payload: spoken('a face'), chunkIndex: 0, chunkCount: 2, keyFrame: true, codec: 'vp8', width: 640, height: 360, at: 5 });
		b.send({ kind: 'video', payload: '', ended: true, room: 1500, without: ['camera'] });
		await settled();
		expect(b.heard.filter(({ here }) => !here)).toEqual([
			{ sessionId: SESSION, userId: '1', senderSocket: a.line.id, kind: 'audio', source: undefined, seq: 0, payload: spoken('how to read it'), pieceMs: 120 },
			{ sessionId: SESSION, userId: '1', senderSocket: a.line.id, kind: 'audio', source: undefined, seq: 7, payload: spoken('good morning'), at: 1234 }
		] as any);
		expect(a.heard.filter(({ here }) => !here)).toEqual([
			{ sessionId: SESSION, userId: '2', senderSocket: b.line.id, kind: 'video', source: 'camera', seq: 3, payload: spoken('a face'), chunkIndex: 0, chunkCount: 2, keyFrame: true, codec: 'vp8', width: 640, height: 360, at: 5 },
			{ sessionId: SESSION, userId: '2', senderSocket: b.line.id, kind: 'video', seq: 0, payload: '', ended: true, room: 1500, without: ['camera'] }
		] as any);
		const all = [...seen(a), ...seen(b)], inside = all.map(({ payload, lock }) => atob(payload || (typeof lock === 'string' ? lock : ''))).join('');
		for (const secret of ['how to read it', 'good morning', 'a face', 'pieceMs', 'keyFrame', 'camera', 'without']) expect(inside).not.toContain(secret);
		for (const name of ['at', 'pieceMs', 'chunkIndex', 'chunkCount', 'keyFrame', 'codec', 'width', 'height', 'room', 'without']) expect(JSON.stringify(all)).not.toContain(`"${name}"`);
		// What the server has to know it still sees.
		expect(seen(b).find(({ source }) => source)).toMatchObject({ sessionId: SESSION, kind: 'video', source: 'camera', seq: 3, lock: 1 });
	});

	test('without a word about it from the server the two find out in the call', async () => {
		const call = new Call(), a = call.add(0, await device('a')), b = call.add(1, await device('b'));
		b.lock.met(undefined);
		b.lock.ready();
		b.send({ seq: 0, payload: spoken('how to read it') }); // the server keeps it for the other one
		b.send({ seq: 5, payload: spoken('hello?') });
		const kept = seen(b).filter(({ seq }) => seq === 0);
		await settled();
		call.join(0);
		for (const piece of [...kept, ...seen(b).filter(({ payload, seq }) => payload && seq === 0)]) a.line.down({ ...piece, userId: '2', senderSocket: b.line.id });
		a.lock.met(undefined);
		a.lock.ready();
		await settled();
		expect([state(a), state(b)]).toEqual(['locked', 'locked']);
		expect(words(a)).toEqual(['how to read it', 'hello?']);
		expect(a.views.concat(b.views).some((view) => view.state === 'open')).toBe(false);
	});

	test('goes on when a line dropped: the same keys, and each sound can be read again', async () => {
		const { call, a, b } = await locked();
		b.send({ seq: 0, payload: spoken('head') });
		b.send({ seq: 1, payload: spoken('tags') });
		b.send({ seq: 2, payload: spoken('one') });
		await settled();
		const before = seen(b).filter(({ lock }) => lock === 1).map((piece) => ({ ...piece, userId: '2', senderSocket: b.line.id }));
		a.heard.length = 0;
		call.join(0);
		for (const piece of before.slice(0, 2)) a.line.down(piece); // as the server does for whoever comes back
		a.lock.ready();
		await settled();
		b.send({ seq: 3, payload: spoken('two') });
		await settled();
		expect(words(a)).toEqual(['head', 'tags', 'two']);
		expect(state(a)).toBe('locked');
		expect(a.views.filter((view) => view.state === 'open')).toEqual([]);
	});

	test('after many dropped lines only the last beginnings are played again', async () => {
		const { call, a, b } = await locked();
		for (let line = 0; line < 12; line++) {
			call.join(1);
			b.lock.ready();
			b.send({ seq: 0, payload: spoken(`head ${line}`) });
			b.send({ seq: 1, payload: spoken(`tags ${line}`) });
			await settled();
		}
		a.heard.length = 0;
		call.join(0);
		expect(words(a)).toEqual([4, 5, 6, 7, 8, 9, 10, 11].flatMap((line) => [`head ${line}`, `tags ${line}`]));
	});

	test('a sound that began while it was left out is heard from its beginning, however much came in between', async () => {
		const { call, a, b } = await locked(), kept: any[] = [], screen = (seq: number, text: string) => a.send({ source: 'screen', seq, payload: spoken(text) });
		call.passes = (data) => { if (data.source) kept.push(data); return data.source ? null : data; };
		screen(0, 'head');
		screen(1, 'tags');
		screen(2, 'lost');
		a.lock.recordsNow(true);
		for (let seq = 2; seq < 1_100; seq++) a.send({ seq, payload: spoken('la') });
		await settled();
		call.passes = (data) => data;
		b.heard.length = 0;
		for (const piece of [...kept, ...kept]) b.line.down(piece); // the server may say it more than once, and only how it began is news
		screen(300, 'music');
		await settled();
		expect([words(b), b.records]).toEqual([['head', 'tags', 'music'], [true]]); // and that they did not record then is none
		// It is what a relay that takes the place of this one needs. An earlier beginning is heard no more, whoever it is said to be from.
		b.heard.length = 0;
		call.join(1);
		screen(0, 'next head');
		screen(1, 'next tags');
		await settled();
		for (const piece of kept) for (const senderSocket of [piece.senderSocket, 'another']) b.line.down({ ...piece, senderSocket });
		await settled();
		expect(words(b)).toEqual(['head', 'tags', 'next head', 'next tags']);
	});

	test('what the server kept of the call before this one takes no place from the voice of now', async () => {
		const before = await locked();
		for (const [seq, text] of ['old head', 'old tags'].entries()) before.a.send({ seq, payload: spoken(text) });
		await settled();
		const kept = seen(before.a).filter(({ payload }) => payload).map((piece) => ({ ...piece, userId: '1', senderSocket: before.a.line.id }));
		expect(kept.map(({ seq, lock }) => [seq, lock])).toEqual([[0, 1], [1, 1]]);
		const call = new Call(), a = call.add(0, await device('a')), b = call.add(1, await device('b'));
		await b.lock.met(await a.lock.card());
		b.lock.ready();
		for (const piece of kept) b.line.down(piece); // whoever comes in gets them, and they are no sign that the other one is here
		await call.wait(20_000);
		expect(state(b)).toBe('waiting'); // and not 'missing'
		await a.lock.met(await b.lock.card());
		a.lock.ready();
		await settled();
		call.passes = (data, from) => { // and in the same moment as those of now, with the same numbers
			if (from === 0 && data.payload) b.line.down(kept[data.seq]);
			return data;
		};
		for (const [seq, text] of ['head', 'tags'].entries()) a.send({ seq, payload: spoken(text) });
		await settled();
		call.passes = (data) => data;
		a.send({ seq: 2, payload: spoken('hello') });
		await settled();
		expect([state(a), state(b), words(b)]).toEqual(['locked', 'locked', ['head', 'tags', 'hello']]);
	});

	test('that one of them records goes along with everything, and stands in the open nowhere', async () => {
		const { call, a, b } = await locked();
		a.lock.recordsNow(true);
		await settled();
		expect(b.records).toEqual([true]);
		// It is in every piece: to hide it, the server has to keep them all.
		a.lock.recordsNow(false);
		await settled();
		call.passes = (data) => (data.payload ? data : null);
		a.lock.recordsNow(true);
		await settled();
		expect(b.records).toEqual([true, false]);
		a.send({ seq: 2, payload: spoken('hello') });
		a.send({ seq: 3, payload: spoken('there') });
		await settled();
		expect([b.records, words(b)]).toEqual([[true, false, true], ['hello', 'there']]);
		expect(a.records).toEqual([]);
		for (const piece of seen(a)) expect(Object.keys(piece).filter((word) => !['sessionId', 'kind', 'seq', 'payload', 'lock', 'ended'].includes(word))).toEqual([]);
	});

	test('hanging up gets through at once, before the call is over here', async () => {
		const { a, b } = await locked();
		a.send({ seq: 2, payload: spoken('bye') });
		a.send({ kind: 'video', payload: '', ended: true, here: 'gone' });
		a.lock.end();
		expect(b.heard.filter(({ here }) => here === 'gone').length).toBe(1);
	});

	test('what goes out just when the call opens stays in its order', async () => {
		const call = new Call(), b = call.add(1, await device('b'));
		b.lock.ready();
		await settled();
		b.send({ seq: 2, payload: spoken('locked') });
		await b.lock.met(null);
		b.send({ seq: 3, payload: spoken('open') });
		await settled();
		expect(seen(b).filter(({ payload }) => payload).map(({ seq, lock }) => [seq, lock])).toEqual([[2, 1], [3, undefined]]);
	});

	test('what the same person says in a voice room is no sign of anything in this call', async () => {
		const call = new Call(), b = call.add(1, await device('b'));
		b.lock.met(undefined);
		b.lock.ready();
		b.line.down({ sessionId: 'channel:room', userId: '1', senderSocket: 'x', kind: 'audio', seq: 9, payload: spoken('hello, room') });
		await settled();
		expect([state(b), b.heard]).toEqual(['asking', []]);
	});

	test('a piece that a dropped line was meant for does not go over the next one', async () => {
		const { a } = await locked(), { line } = a, before = line.sent.length;
		a.send({ seq: 9, payload: spoken('late') });
		(line as any).id = 'another';
		await settled();
		expect(line.sent.length).toBe(before);
	});
});

describe('a server that cheats', () => {
	test('cannot change a piece, or say that it is another one', async () => {
		const { call, a, b } = await locked();
		const changes: ((data: any) => any)[] = [
			(data) => ({ ...data, seq: data.seq + 1 }), (data) => ({ ...data, kind: 'video' }), (data) => ({ ...data, source: 'screen' }),
			(data) => ({ ...data, payload: btoa(atob(data.payload).replace(/.$/s, (last) => String.fromCharCode(last.charCodeAt(0) ^ 1))) }),
			(data) => ({ ...data, lock: undefined }), (data) => ({ ...data, userId: '3' }), (data) => ({ ...data, payload: spoken('mine') }),
			(data) => ({ ...data, payload: '', lock: data.payload, ended: true })
		];
		for (const change of changes) {
			call.passes = change;
			a.send({ seq: 10, payload: spoken('hello') });
			await settled();
		}
		expect(words(b)).toEqual([]);
		call.passes = (data) => data;
		a.send({ seq: 11, payload: spoken('hello') });
		await settled();
		expect(words(b)).toEqual(['hello']);
		expect(state(b)).toBe('locked');
	});

	test('cannot play something twice, and not to the one who said it', async () => {
		const { a, b } = await locked();
		a.send({ seq: 10, payload: spoken('yes') });
		await settled();
		const piece = { ...seen(a).at(-1), userId: '1', senderSocket: 'another' };
		b.line.down(piece);
		a.line.down({ ...piece, userId: '2' });
		await settled();
		expect(words(b)).toEqual(['yes']);
		expect(words(a)).toEqual([]);
	});

	test('cannot play it twice by handing over the key once more', async () => {
		const sams = await device('a'), { a, b } = await locked(new Call(), sams), hello = JSON.parse(await a.lock.card()).hello, mine = JSON.parse(await b.lock.card()).hello;
		const from = { userId: '1', senderSocket: 'another' }, keys = { ...seen(a).find(({ lock }) => lock?.keys), ...from };
		a.send({ seq: 10, payload: spoken('yes') });
		await settled();
		const piece = { ...seen(a).at(-1), ...from };
		b.line.down(keys);
		await settled();
		b.line.down(piece);
		await settled();
		// Nor when so many newer ones have come that the first one is forgotten.
		for (const kid of [16, 32, 48, 64]) {
			await b.lock.met(JSON.stringify({ keys: await handOver(SESSION, { user: 'user-1', hello }, [{ user: 'user-2', hello: mine }], kid, new Uint8Array(32), sams) }));
		}
		b.line.down(keys);
		await settled();
		b.line.down(piece);
		await settled();
		expect([state(b), words(b)]).toEqual(['locked', ['yes']]);
	});

	test('cannot hand over a key of its own in the name of the other one', async () => {
		const sams = await device('a'), call = new Call(), a = call.add(0, sams), b = call.add(1, await device('b'));
		const hello = JSON.parse(await a.lock.card()).hello, mine = JSON.parse(await b.lock.card()).hello;
		const key = async (signedBy: typeof sams) => JSON.stringify({ hello, keys: await handOver(SESSION, { user: 'user-1', hello }, [{ user: 'user-2', hello: mine }], 0, new Uint8Array(32), signedBy) });
		b.lock.ready();
		await b.lock.met(await key(await device('a')));
		expect(state(b)).toBe('waiting');
		await b.lock.met(await key(sams));
		expect(state(b)).toBe('locked');
	});

	test('cannot open a call that was locked, with no message in the open and no story about an older app', async () => {
		const { a, b } = await locked();
		b.line.down({ sessionId: SESSION, userId: '1', senderSocket: 'x', kind: 'audio', seq: 0, payload: spoken('head') });
		b.line.down({ sessionId: SESSION, userId: '1', senderSocket: 'x', kind: 'audio', seq: 20, payload: spoken('I am her') });
		b.line.down({ sessionId: SESSION, userId: '1', senderSocket: 'x', kind: 'video', seq: 0, payload: '', ended: true, room: 1, without: ['camera'] });
		b.line.down({ sessionId: SESSION, userId: '1', senderSocket: 'x', kind: 'video', seq: 0, payload: '', ended: true, lock: { none: 1 } });
		b.lock.met(null);
		await settled();
		expect(b.heard.filter(({ here }) => here !== 'yes')).toEqual([]);
		b.send({ seq: 4, payload: spoken('still shut') });
		await settled();
		expect(JSON.stringify(seen(b))).not.toContain(spoken('still shut'));
		expect([state(a), state(b)]).toEqual(['locked', 'locked']);
	});

	test('cannot silence a call with a hello that comes late, of another device of theirs or of an earlier call', async () => {
		const hers = await device('a'), his = await device('b');
		for (const other of [await device('a2'), hers]) {
			const call = new Call(), a = call.add(0, hers), b = call.add(1, his), before = new Call().add(0, other);
			await b.lock.met(await a.lock.card());
			await a.lock.met(await b.lock.card()); // with his key, so she has all she needs
			b.lock.ready();
			await b.lock.met(await before.lock.card());
			a.lock.ready();
			await call.wait(3_000);
			expect([state(a), state(b)]).toEqual(['locked', 'locked']);
			a.send({ seq: 2, payload: spoken('hello') });
			b.send({ seq: 2, payload: spoken('hi') });
			await settled();
			expect([words(a), words(b)]).toEqual([['hi'], ['hello']]);
		}
	});

	test('cannot put its own keys in between', async () => {
		const call = new Call(), a = call.add(0, await device('a')), b = call.add(1, await device('b')), between = new Call();
		// It is a device of its own that says it is the other one's. To the one who is called it is new, and counts as such...
		const fake = between.add(0, await device('a'));
		const card = JSON.parse(await a.lock.card());
		b.lock.met(JSON.stringify({ hello: { ...card.hello, call: JSON.parse(await fake.lock.card()).hello.call } }));
		await settled();
		// ...but what is not signed by the device it names ends the call.
		expect(b.lock.view).toEqual({ state: 'wrong', why: 'signature' });
		b.send({ seq: 2, payload: spoken('hello') });
		await settled();
		expect(seen(b)).toEqual([]);
	});

	test('a device that was known with other keys ends the call as well', async () => {
		const call = new Call(), mine = await device('b'), real = await device('a');
		mine.known.set('user-1 a', real.device);
		const a = call.add(0, await device('a')), b = call.add(1, mine);
		b.lock.met(await a.lock.card());
		await settled();
		expect(b.lock.view).toEqual({ state: 'wrong', why: 'changed-keys' });
	});

	test('a key from another call, or for another device, opens nothing', async () => {
		const first = await locked(), second = new Call(), b = second.add(1, await device('b'));
		b.lock.met(await first.a.lock.card());
		b.lock.ready();
		await settled();
		expect(state(b)).toBe('waiting');
		const keys = seen(first.a).find(({ lock }) => lock?.keys);
		b.line.down({ ...keys, userId: '1', senderSocket: 'x' });
		await settled();
		expect(state(b)).toBe('waiting');
	});

	test('the call says so when the key does not come, and goes on trying', async () => {
		const call = new Call(), a = call.add(0, await device('a')), b = call.add(1, await device('b'));
		call.passes = (data, from) => (from === 0 && data.lock?.keys ? { ...data, lock: { hello: data.lock.hello } } : data);
		b.lock.met(await a.lock.card());
		b.lock.ready();
		a.lock.met(await b.lock.card());
		a.lock.ready();
		await settled();
		expect([state(a), state(b)]).toEqual(['locked', 'waiting']);
		await call.wait(10_000);
		b.wire.on('wabidb-media', () => {}); // one more that listens: the time goes on
		await call.wait(6_000);
		expect(state(b)).toBe('missing');
		b.lock.tryAgain();
		expect(state(b)).toBe('waiting');
		call.passes = (data) => data;
		await call.wait(3_000);
		expect(state(b)).toBe('locked');
		expect(b.views.map((view) => view.state)).toEqual(['asking', 'waiting', 'missing', 'waiting', 'locked']);
	});
});

describe('an older app, or a device without a key', () => {
	test('an app that is known to be older: the sign first, then in the open, as it always was', async () => {
		const call = new Call(), b = call.add(1, await device('b'));
		b.lock.met(null);
		b.lock.ready();
		await settled();
		expect(b.lock.view).toEqual({ state: 'open', why: 'older-app' });
		expect(b.begun).toBe(1);
		b.send({ seq: 0, payload: spoken('head'), pieceMs: 120 });
		b.send({ seq: 2, payload: spoken('hello'), at: 7 });
		expect(seen(b).filter(({ payload }) => payload)).toEqual([
			{ sessionId: SESSION, userId: '2', kind: 'audio', seq: 0, payload: spoken('head'), pieceMs: 120 },
			{ sessionId: SESSION, userId: '2', kind: 'audio', seq: 2, payload: spoken('hello'), at: 7 }
		]);
		b.line.down({ sessionId: SESSION, userId: '1', senderSocket: 'x', kind: 'audio', seq: 4, payload: spoken('hi') });
		expect(words(b)).toEqual(['hi']);
	});

	test('as long as the sign is not on the screen, nothing goes out in the open', async () => {
		let drawn = () => {};
		const call = new Call(), b = call.add(1, await device('b'), { drawing: () => new Promise<void>((done) => { drawn = done; }) });
		b.lock.met(null);
		b.lock.ready();
		await settled();
		expect(state(b)).toBe('open');
		b.send({ seq: 2, payload: spoken('hello') });
		await settled();
		expect(JSON.stringify(seen(b))).not.toContain(spoken('hello'));
		drawn();
		await settled();
		b.send({ seq: 2, payload: spoken('hello') });
		expect(seen(b).at(-1).payload).toBe(spoken('hello'));
	});

	test('found out in the call: nothing was in the open before, and its voice is heard from its beginning', async () => {
		const call = new Call(), b = call.add(1, await device('b'));
		b.lock.met(undefined);
		b.lock.ready();
		b.send({ seq: 0, payload: spoken('head') });
		b.send({ seq: 2, payload: spoken('is anybody there') });
		await settled();
		const old = { sessionId: SESSION, userId: '1', senderSocket: 'x', kind: 'audio' };
		b.line.down({ ...old, seq: 0, payload: spoken('old head') });
		b.line.down({ ...old, seq: 1, payload: spoken('old tags') });
		await settled();
		expect(state(b)).toBe('asking'); // the server keeps these, they may be from before
		expect(JSON.stringify(seen(b))).not.toContain(spoken('is anybody there'));
		b.line.down({ ...old, seq: 2, payload: spoken('first') });
		await settled();
		b.line.down({ ...old, seq: 3, payload: spoken('second') });
		expect(b.lock.view).toEqual({ state: 'open', why: 'older-app' });
		expect(words(b)).toEqual(['old head', 'old tags', 'second']);
		expect(b.begun).toBe(1);
	});

	test('one that says nothing at all', async () => {
		for (const [who, patience] of [[0, 5_000], [1, 15_000]] as const) {
			const call = new Call(), side = call.add(who, await device('x'));
			side.lock.met(undefined);
			side.lock.ready();
			await call.wait(patience - 500);
			expect(state(side)).toBe('asking');
			await call.wait(1_000);
			expect(side.lock.view).toEqual({ state: 'open', why: 'older-app' });
		}
	});

	test('a device without a key says so, and the other one knows the reason', async () => {
		for (const card of [true, false]) {
			const call = new Call(), a = call.add(0, null), b = call.add(1, await device('b'));
			b.lock.met(card ? await a.lock.card() : undefined);
			b.lock.ready();
			a.lock.met(card ? await b.lock.card() : undefined);
			a.lock.ready();
			await settled();
			expect([a.lock.view, b.lock.view]).toEqual([{ state: 'open', why: 'no-key-here' }, { state: 'open', why: 'no-key-there' }]);
			a.send({ seq: 2, payload: spoken('hi') });
			b.send({ seq: 2, payload: spoken('hello') });
			await settled();
			expect([words(a), words(b)]).toEqual([['hello'], ['hi']]);
		}
	});

	test('its voice was here before it said why: then the sign is put right', async () => {
		const call = new Call(), b = call.add(1, await device('b')), from = { sessionId: SESSION, userId: '1', senderSocket: 'x', payload: '' };
		b.lock.met(undefined);
		b.lock.ready();
		b.line.down({ ...from, kind: 'audio', seq: 2, payload: spoken('hi') });
		await settled();
		expect(b.lock.view).toEqual({ state: 'open', why: 'older-app' });
		b.line.down({ ...from, kind: 'video', seq: 0, ended: true, lock: { none: 1 } });
		await settled();
		expect([b.lock.view, b.begun]).toEqual([{ state: 'open', why: 'no-key-there' }, 1]);
	});

	test('where calls were locked before, nothing goes out until the person says so', async () => {
		const call = new Call(), b = call.add(1, await device('b'), { lockedBefore: true });
		b.lock.met(null);
		b.lock.ready();
		b.send({ seq: 2, payload: spoken('hello') });
		b.line.down({ sessionId: SESSION, userId: '1', senderSocket: 'x', kind: 'audio', seq: 2, payload: spoken('hi') });
		await settled();
		expect(b.lock.view).toEqual({ state: 'ask', why: 'older-app' });
		expect([words(b), seen(b).filter(({ payload }) => payload)]).toEqual([[], []]);
		// Nothing of it is heard, but the call knows that they are there, and when they hang up.
		const empty = { sessionId: SESSION, userId: '1', senderSocket: 'x', kind: 'video', seq: 0, payload: '', ended: true };
		expect(b.heard.at(-1)).toMatchObject({ payload: '', ended: true });
		b.line.down({ ...empty, here: 'gone' });
		expect(b.heard.at(-1)).toMatchObject({ here: 'gone' });
		b.lock.talkAnyway();
		await settled();
		b.send({ seq: 2, payload: spoken('hello') });
		expect([b.lock.view, b.begun, seen(b).at(-1).payload]).toEqual([{ state: 'open', why: 'older-app' }, 1, spoken('hello')]);
	});

	test('while the person is asked, the other app hears that they are here, and nothing else', async () => {
		const call = new Call(), b = call.add(1, await device('b'), { lockedBefore: true }), empty = { kind: 'video', payload: '', ended: true };
		b.lock.met(null);
		b.lock.ready();
		await settled();
		const before = seen(b).length;
		b.send({ ...empty, room: 1500 });
		b.send({ ...empty, here: 'ask', room: 1500 });
		b.send({ seq: 2, payload: spoken('hello') });
		b.send({ ...empty, here: 'yes' });
		b.lock.recordsNow(true);
		await settled();
		const here = (word: string) => ({ sessionId: SESSION, kind: 'video', seq: 0, payload: '', ended: true, here: word });
		expect([state(b), seen(b).slice(before)]).toEqual(['ask', [here('ask'), here('yes'), here('yes')]]);
	});

	test('an open call gets locked when the other app can after all, and begins anew', async () => {
		const call = new Call(), a = call.add(0, await device('a')), b = call.add(1, await device('b'));
		a.lock.ready();
		call.passes = () => null;
		await call.wait(6_000);
		expect(state(a)).toBe('open');
		call.passes = (data) => data;
		b.lock.ready();
		await settled();
		expect([state(a), state(b)]).toEqual(['locked', 'locked']);
		expect(a.begun).toBe(2);
		a.send({ seq: 2, payload: spoken('hello') });
		await settled();
		expect(words(b)).toEqual(['hello']);
		expect(JSON.stringify(seen(a))).not.toContain(spoken('hello'));
	});
});

describe('whose device it is', () => {
	test('a new one is let in by itself, and known from then on', async () => {
		const mine = await device('b'), { a } = await locked(new Call(), await device('a'), mine);
		expect(mine.known.get('user-1 a')?.sign).toBe(JSON.parse(await a.lock.card()).hello.sign);
	});

	test('unless the person wants to be asked', async () => {
		const mine = await device('b', { takesNew: false }), { call, a, b } = await locked(new Call(), await device('a'), mine);
		expect(state(b)).toBe('new-device');
		expect(mine.known.size).toBe(0);
		expect(JSON.parse(await b.lock.card()).keys).toBeUndefined();
		expect(seen(b).filter(({ lock }) => lock?.keys)).toEqual([]);
		a.send({ seq: 2, payload: spoken('hello') });
		await settled();
		expect(words(b)).toEqual([]);
		b.lock.accept();
		await call.wait(1_000); // it said its key just now, so it says it again a second later
		expect([state(a), state(b)]).toEqual(['locked', 'locked']);
		expect(mine.known.size).toBe(1);
	});

	test('another device of theirs comes too late, and gets nothing', async () => {
		const { call, a, b } = await locked(), other = new Call(), second = other.add(0, await device('a2'));
		b.line.down({ sessionId: SESSION, userId: '1', senderSocket: 'x', kind: 'video', seq: 0, payload: '', ended: true, lock: JSON.parse(await second.lock.card()) });
		await settled();
		await call.wait(3_000);
		b.send({ seq: 2, payload: spoken('for one') });
		await settled();
		expect(words(a)).toEqual(['for one']);
		expect(JSON.stringify(seen(b).filter(({ lock }) => lock?.keys))).not.toContain('"a2"');
	});

	test('the first that has shown that it is theirs stays, also when another one says hello in the same moment', async () => {
		const mine = await device('b'), { verify } = mine, go: Record<string, () => void> = {};
		mine.verify = async (sign, text, signature) => {
			for (const slow of ['wabi-call-sdp-v1', '"a2"']) if (text.includes(slow)) await new Promise<void>((done) => { go[slow] = done; });
			return verify(sign, text, signature);
		};
		const call = new Call(), a = call.add(0, await device('a')), b = call.add(1, mine), second = new Call().add(0, await device('a2'));
		await a.lock.met(await b.lock.card());
		await b.lock.met(await a.lock.card());
		const taken = b.lock.takes('call-offer', await a.lock.signed('call-offer', { type: 'offer', sdp: 'hers' }));
		await settled();
		const other = b.lock.met(await second.lock.card());
		await settled();
		go['wabi-call-sdp-v1']();
		expect(await taken).toBe(true);
		go['"a2"']();
		await other;
		b.lock.detach(b.wire);
		expect(state(b)).toBe('locked');
	});

	test('two that say hello right behind each other: what one of them is given, the other is not', async () => {
		for (const answers of [false, true]) {
			const mine = await device('b'), { sign } = mine, sealed: (() => void)[] = [];
			mine.sign = async (text) => { if (text.includes('wabi-call-keys-v1')) await new Promise<void>((done) => sealed.push(done)); return sign(text); };
			const call = new Call(), a = call.add(0, await device('a')), b = call.add(1, mine), other = new Call().add(0, await device('a2'));
			if (!answers) b.lock.ready();
			await b.lock.met(await other.lock.card());
			const card = answers ? b.lock.card() : null;
			await settled();
			expect(sealed.length).toBe(1); // the key for that one is on its way
			await b.lock.met(await a.lock.card());
			b.lock.ready();
			for (let round = 0; round < 3; round++) {
				for (const done of sealed.splice(0)) done();
				await settled();
			}
			const given = [...seen(b).map(({ lock }) => lock?.keys), card && JSON.parse(await card).keys].filter(Boolean).map(({ kid, for: [[id]] }) => `${kid} ${id}`);
			expect([...new Set(given)]).toEqual(['0 a']);
			a.lock.ready();
			await settled();
			for (const done of sealed.splice(0)) done();
			b.send({ seq: 2, payload: spoken('hello') });
			await settled();
			expect([state(a), state(b), words(a)]).toEqual(['locked', 'locked', ['hello']]);
		}
	});

	test('the one that takes the place of a device that said nothing more gets a new key', async () => {
		const call = new Call(), a = call.add(0, await device('a')), b = call.add(1, await device('b'));
		const gone = new Call().add(0, await device('a2'));
		b.lock.met(await gone.lock.card());
		b.lock.ready();
		await settled();
		const first = seen(b).find(({ lock }) => lock?.keys);
		a.lock.ready();
		await settled();
		expect([state(a), state(b)]).toEqual(['locked', 'locked']);
		expect(b.begun).toBe(1);
		const second = seen(b).filter(({ lock }) => lock?.keys).at(-1);
		expect([first.lock.keys.kid, second.lock.keys.kid]).toEqual([0, 16]);
		b.send({ seq: 2, payload: spoken('hello') });
		await settled();
		expect(words(a)).toEqual(['hello']);
	});
});

describe('from device to device', () => {
	const offer = { type: 'offer', sdp: 'a=fingerprint:sha-256 AA', number: 3 }, answer = { type: 'answer', sdp: 'a=fingerprint:sha-256 BB', number: 3 };

	test('each side signs for its own end, and then it is locked', async () => {
		const call = new Call(), a = call.add(0, await device('a')), b = call.add(1, await device('b'));
		a.wire.off('wabidb-media', [...(a.wire as any).listeners][0]);
		b.wire.off('wabidb-media', [...(b.wire as any).listeners][0]);
		const sent = JSON.parse(JSON.stringify(await a.lock.signed('call-offer', offer)));
		const { type, lock, ...others } = sent; // the server may write it in another order
		expect(await b.lock.takes('call-offer', { ...others, lock, type })).toBe(true);
		expect(await a.lock.takes('call-answer-sdp', await b.lock.signed('call-answer-sdp', answer))).toBe(true);
		expect([state(a), state(b)]).toEqual(['locked', 'locked']);
	});

	test('it says who records as well, and a browser may write its description down in its own way', async () => {
		const call = new Call(), a = call.add(0, await device('a')), b = call.add(1, await device('b'));
		a.lock.recordsNow(true);
		const ofTheBrowser = { toJSON: () => offer }, sent = JSON.parse(JSON.stringify(await a.lock.signed('call-offer', ofTheBrowser)));
		expect(sent).toMatchObject(offer);
		expect(await b.lock.takes('call-offer', sent)).toBe(true);
		expect(b.records).toEqual([true]);
		expect(await b.lock.takes('call-offer', { ...sent, lock: { ...sent.lock, records: undefined } })).toBe(false);
		expect(b.lock.view).toEqual({ state: 'wrong', why: 'signature' });
	});

	test('an offer from another device of theirs is passed over, and the call goes on', async () => {
		const { b } = await locked(), second = new Call().add(0, await device('a2'));
		expect(await b.lock.takes('call-offer', await second.lock.signed('call-offer', offer))).toBe(false);
		expect(state(b)).toBe('locked');
	});

	test('a fingerprint that somebody has changed ends the call; so does an answer that is no answer', async () => {
		for (const change of [(one: any) => ({ ...one, sdp: 'a=fingerprint:sha-256 CC' }), (one: any) => ({ ...one, number: 4 }), ({ lock: _, ...one }: any) => one]) {
			const call = new Call(), a = call.add(0, await device('a')), b = call.add(1, await device('b'));
			await b.lock.met(await a.lock.card());
			await a.lock.met(await b.lock.card());
			expect(await b.lock.takes('call-offer', change(await a.lock.signed('call-offer', offer)))).toBe(false);
			expect(b.lock.view).toEqual({ state: 'wrong', why: 'signature' });
		}
		const call = new Call(), a = call.add(0, await device('a')), b = call.add(1, await device('b'));
		expect(await b.lock.takes('call-answer-sdp', await a.lock.signed('call-offer', offer))).toBe(false);
	});

	test('a description that was signed in an earlier call of the same two counts in no other one', async () => {
		const hers = await device('a'), his = await device('b'), before = await locked(new Call(), hers, his), { a, b } = before;
		const offered = await a.lock.signed('call-offer', offer), answered = await b.lock.signed('call-answer-sdp', answer);
		expect([await b.lock.takes('call-offer', offered), await a.lock.takes('call-answer-sdp', answered)]).toEqual([true, true]);
		// It ends the call, or is passed over where the key of the real one is here.
		for (const [who, what, old, card, then] of [[1, 'call-offer', offered, true, 'wrong'], [0, 'call-answer-sdp', answered, false, 'wrong'], [0, 'call-answer-sdp', answered, true, 'locked']] as const) {
			const call = new Call(), sides = [call.add(0, hers), call.add(1, his)];
			await sides[1].lock.met(await sides[0].lock.card());
			await sides[0].lock.met(card ? await sides[1].lock.card() : undefined);
			expect([await sides[who].lock.takes(what, old), state(sides[who])]).toEqual([false, then]);
		}
	});

	test('whoever rings has heard nothing of the other device when the server leaves the cards out: only then an offer may name nobody', async () => {
		const unnamed = await new Call().add(0, await device('a')).lock.signed('call-offer', offer);
		for (const [who, card, may] of [[1, undefined, true], [1, 'hers', false], [0, undefined, false]] as const) {
			const other = new Call().add(who ? 0 : 1, await device('a')), side = new Call().add(who, await device('b'));
			await side.lock.met(card && await other.lock.card());
			const theirs = who ? unnamed : await new Call().add(1, await device('a')).lock.signed('call-offer', offer);
			expect([await side.lock.takes('call-offer', theirs), state(side) === 'wrong']).toEqual([may, !may]);
		}
	});

	test('an older app connects in the open, and the call says so; where it was locked before, it asks first', async () => {
		const call = new Call(), b = call.add(1, await device('b')), before = new Call().add(1, await device('b'), { lockedBefore: true });
		b.lock.met(undefined);
		expect(await b.lock.takes('call-offer', offer)).toBe(true);
		expect(b.lock.view).toEqual({ state: 'open', why: 'older-app' });
		let taken: boolean | null = null;
		const waits = before.lock.takes('call-offer', offer).then((may) => { taken = may; });
		await settled();
		expect([state(before), taken]).toEqual(['ask', null]);
		before.lock.talkAnyway();
		await waits;
		expect(taken as boolean | null).toBe(true);
	});

	test('what waits for the person is let in by their yes to this very device, and by nothing else', async () => {
		/** What becomes of a description while the person is asked, and then a device says hello that needs no question. */
		const waits = async (b: Side, description: object) => {
			let taken: boolean | null = null;
			const done = b.lock.takes('call-offer', description).then((may) => { taken = may; });
			await settled();
			expect(taken).toBeNull();
			return async () => { await done; return taken; };
		};
		// A device that is new, and then the one that is known.
		const known = await device('a'), mine = await device('b', { takesNew: false });
		await mine.keep('user-1', known.device);
		const a = new Call().add(0, known), b = new Call().add(1, mine), stranger = new Call().add(0, await device('x'));
		const first = await waits(b, await stranger.lock.signed('call-offer', offer));
		expect(state(b)).toBe('new-device');
		await b.lock.met(await a.lock.card());
		expect(await first()).toBe(false);
		// Nobody has signed it, and then the other app can lock after all.
		const asks = new Call().add(1, await device('b'), { lockedBefore: true }), second = await waits(asks, offer);
		expect(state(asks)).toBe('ask');
		await asks.lock.met(await a.lock.card());
		expect(await second()).toBe(false);
	});

	test('a call with a connection that nobody signed for stays open until its end, and says so', async () => {
		const call = new Call(), a = call.add(0, await device('a')), b = call.add(1, await device('b'));
		expect(await b.lock.takes('call-offer', offer)).toBe(true);
		await b.lock.met(await a.lock.card());
		expect(await b.lock.takes('call-offer', await a.lock.signed('call-offer', offer))).toBe(true);
		b.lock.ready();
		await settled();
		expect(b.lock.view).toEqual({ state: 'open', why: 'older-app' });
	});

	test('when it gives way to the one through the server, the keys go over there first', async () => {
		const call = new Call(), a = call.add(0, await device('a')), b = call.add(1, await device('b'));
		b.lock.met(await a.lock.card());
		a.lock.met(JSON.stringify({ hello: JSON.parse(await b.lock.card()).hello }));
		await b.lock.takes('call-offer', await a.lock.signed('call-offer', offer));
		await a.lock.takes('call-answer-sdp', await b.lock.signed('call-answer-sdp', answer));
		call.join(0);
		call.join(1);
		expect(state(a)).toBe('waiting');
		a.lock.ready();
		b.lock.ready();
		a.send({ seq: 2, payload: spoken('still here') });
		await settled();
		expect([state(a), state(b), words(b)]).toEqual(['locked', 'locked', ['still here']]);
	});

	test('the end of a call is an answer too', async () => {
		const before = new Call().add(1, await device('b'), { lockedBefore: true }), waits = before.lock.takes('call-offer', offer);
		await settled();
		before.lock.end();
		expect(await waits).toBe(false);
	});
});
