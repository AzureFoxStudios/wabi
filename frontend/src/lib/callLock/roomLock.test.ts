import { afterEach, describe, expect, test } from 'bun:test';
import { fromBase64, toBase64 } from './bytes';
import { descriptionText, makeHello } from './callKeys';
import type { Piece } from './callPieces';
import { generationOf } from './mine';
import { readHeader } from './sframe';
import { device, settled, spoken, usedTwice } from './testCall';
import { GROUP, type Person } from './testGroup';
import { lockOf, Room } from './testRoom';

let rooms: Room[] = [];
const room = (): Room => { const one = new Room(); rooms.push(one); return one; };
/** One after the other comes in, each with a device of their own. Nobody says anything. */
async function voices(count: number): Promise<{ call: Room; people: Person[] }> {
	const call = room(), people: Person[] = [];
	for (let user = 1; user <= count; user++) {
		const one = call.person(`user-${user}`, await device(`of ${user}`));
		people.push(one);
		await one.enters();
	}
	await settled();
	return { call, people };
}
const says = async (one: Person, text: string): Promise<void> => { one.says(text); await settled(); };
/** Who was given a key by whom, one after the other. */
const keys = (call: Room, from?: Person, to?: Person) => call.said.filter((one) => one.words.keys && (!from || one.from === from) && (!to || one.to === to.socket));
const sent = (call: Room, { socket }: Person): Piece[] => call.pieces.filter((piece) => piece.senderSocket === socket && piece.payload);
const kidOf = (call: Room, from: Person): number => readHeader(fromBase64(sent(call, from).at(-1)!.payload!)!)!.kid;
const states = (...people: Person[]) => people.map((one) => one.state);
const begins = async (one: Person, text: string): Promise<void> => {
	for (const [seq, what] of ['head', 'tags'].entries()) one.send({ seq, payload: spoken(`${text} ${what}`) });
	await settled();
};

afterEach(() => {
	for (const call of rooms) expect(call.twice).toEqual([]);
	expect(usedTwice.splice(0)).toEqual([]);
	for (const { people } of rooms) for (const { user, diary } of people) {
		for (const [at, line] of diary.entries()) if (line.startsWith('gives ') && line !== `gives ${user}`) expect(diary.slice(0, at)).toContain(line.replace('gives', 'sees'));
	}
	rooms = [];
});

describe('a voice room', () => {
	test('only who says something hands out a key, to everybody in the room and before the first word', async () => {
		const { call, people } = await voices(5), [a, b, c] = people;
		await call.wait(10_000);
		expect([call.said, call.wanted, states(...people)]).toEqual([[], [], ['locked', 'locked', 'locked', 'locked', 'locked']]);
		await says(a, 'hello from a');
		expect(people.map((one) => one.words)).toEqual([[], ['hello from a'], ['hello from a'], ['hello from a'], ['hello from a']]);
		await says(b, 'hello from b');
		expect(c.words).toEqual(['hello from a', 'hello from b']);
		expect([keys(call, a).length, keys(call, b).length, keys(call).length]).toEqual([4, 4, 8]);
		// The cards of the four others, and nobody who only listens has asked for one.
		expect(call.wanted.map(({ from, of }) => [from.user, of.length])).toEqual([['user-1', 4], ['user-2', 3]]);
		for (const one of people) expect(one.views.map(({ state }) => state)).toEqual(one === a ? ['alone', 'locked'] : ['locked']);
		const open = JSON.stringify([call.pieces, call.said.map(({ words }) => words)]) + call.pieces.map(({ payload }) => atob(payload)).join('');
		for (const word of ['hello', 'from ']) expect(open).not.toContain(word);
	});

	test('who comes later hears from then on and how the sound began, and nothing of before, whatever the server hands them', async () => {
		const { call, people: [a, b] } = await voices(2);
		await begins(a, 'voice');
		await says(a, 'before');
		const before = sent(call, a), c = call.person('user-3', await device('c'));
		await c.enters();
		await settled();
		await says(a, 'after');
		for (const piece of before) c.hears(piece);
		await call.wait(3_000);
		expect([c.words, b.words]).toEqual([['voice head', 'voice tags', 'after'], ['voice head', 'voice tags', 'before', 'after']]);
		// A step is enough for that, and who was there works it out.
		expect([kidOf(call, a), keys(call, a, b).length, keys(call, a, c).length]).toEqual([1, 1, 1]);
	});

	test('who came before the first word costs no step, and hears how the sound began as it went out', async () => {
		const { call, people: [a, b, c] } = await voices(3);
		await begins(a, 'voice');
		await says(a, 'word');
		expect([b.words, c.words, kidOf(call, a)]).toEqual([['voice head', 'voice tags', 'word'], ['voice head', 'voice tags', 'word'], 0]);
		expect(keys(call).filter(({ words }) => words.begins)).toEqual([]);
	});

	test('people leave: one new key for all of them together, and nobody stops for it', async () => {
		const { call, people: [a, b, c, d, e] } = await voices(5), said: string[] = [];
		const talks = async (ms: number) => { for (let gone = 0; gone < ms; gone += 500) { said.push(`word ${said.length}`); await says(a, said.at(-1)!); await call.wait(500); } };
		await talks(1_000);
		const before = keys(call).length;
		c.leaves();
		await talks(4_000);
		d.leaves(true);
		await talks(5_500);
		expect([keys(call).length, generationOf(kidOf(call, a))]).toEqual([before, 0]);
		await talks(3_000);
		expect([keys(call).slice(before).map(({ to }) => to), generationOf(kidOf(call, a))]).toEqual([[b.socket, e.socket], 1]);
		expect([b.words, e.words]).toEqual([said, said]);
		const late = sent(call, a).slice(-3);
		for (const one of [c, d]) { one.heard.length = 0; for (const piece of late) one.hears(piece); }
		await call.wait(3_000);
		expect([c.words, d.words]).toEqual([[], []]);
	});

	test('the next key counts when everybody has it, and until then they hear what is locked with the one of before', async () => {
		const { call, people: [a, ...others] } = await voices(9), gone = others.pop()!, said: string[] = [];
		const word = async () => { said.push(`word ${said.length}`); await says(a, said.at(-1)!); };
		await word();
		gone.leaves();
		await call.wait(9_500);
		call.roomy = () => false;
		const before = keys(call, a).length, went: [number, number][] = [];
		for (let half = 0; half < 8; half++) { await call.wait(500); await word(); went.push([keys(call, a).length - before, generationOf(kidOf(call, a))]); }
		// Three of them in half a second, and the voice goes on beside it.
		expect(went).toEqual([[3, 0], [6, 0], [7, 1], [7, 1], [7, 1], [7, 1], [7, 1], [7, 1]]);
		for (const one of others) expect(one.words).toEqual(said);
		// And their pages are done with the one of before, soon after the new one has come into use.
		await call.wait(6_000);
		for (const { lock } of others) expect([...lock!['devices'].values()].find(({ end }) => end.user === 'user-1')!.keys.size).toBe(1);
	});

	test('a device that can be told nothing holds nobody up', async () => {
		const { call, people: [a, b, c] } = await voices(3), identity = await device('odd'), odd = call.person('user-4', identity);
		const broken = Uint8Array.from({ length: 65 }, (_, at) => (at ? 7 : 4)); // a point that is on no curve
		const card = JSON.stringify({ hello: await makeHello(GROUP, 'user-4', identity, toBase64(broken)) });
		await odd.enters();
		odd.card = card;
		await says(a, 'one');
		c.leaves();
		await call.wait(11_000);
		await says(a, 'two');
		expect([b.words, generationOf(kidOf(call, a)), keys(call, a, odd)]).toEqual([['one', 'two'], 1, []]);
	});

	test('who is silent makes the new key with the next word, and the one who left cannot read that one', async () => {
		const { call, people: [a, b, c, d] } = await voices(4);
		await says(a, 'one');
		await call.wait(40_000);
		const { length } = call.said;
		c.leaves();
		await call.wait(60_000);
		expect(call.said.length).toBe(length);
		d.leaves(); // only a moment ago
		await says(a, 'two');
		for (const one of [c, d]) one.hears(sent(call, a).at(-1));
		await call.wait(3_000);
		expect([b.words, c.words, d.words, generationOf(kidOf(call, a)), keys(call, a).length - length]).toEqual([['one', 'two'], ['one'], ['one'], 1, 1]);
	});

	test('a weak line: three keys in half a second, first for who has spoken last, and no word waits longer than two seconds', async () => {
		const { call, people } = await voices(20), [a, b] = people, last = people.slice(-4, -1);
		for (const one of last) { await says(one, 'hm'); await call.wait(500); }
		call.roomy = (one) => one !== a;
		const before = call.said.length;
		a.says('first');
		await settled();
		// The others' cards, sixteen at a time: two times there and back.
		const told = () => keys(call, a).slice(0).map(({ to }) => call.inside.get(to)!.user);
		expect(told().slice(0, 3)).toEqual(last.map((one) => one.user).reverse());
		expect(sent(call, a).length).toBe(1); // it has gone out, and waits for the key over there
		const went = [told().length];
		for (let half = 0; half < 8; half++) { await call.wait(500); await says(a, `word ${half}`); went.push(told().length); }
		expect(went).toEqual([3, 6, 9, 12, 15, 18, 19, 19, 19]);
		expect(call.said.slice(before).filter(({ words }) => words.ask)).toEqual([]);
		expect([last[0].words.at(-9), b.words.at(-1)]).toEqual(['first', 'word 7']);
		for (const one of people.slice(1)) expect(one.words.slice(-2)).toEqual(['word 6', 'word 7']);
	});

	test('the cards do not come: after two seconds the word goes out all the same, and later they hear it', async () => {
		const { call, people: [a, b] } = await voices(2);
		call.hands = () => null;
		call.speaks = (words, from) => (from === b ? null : words); // and what they ask for gets lost
		a.says('one');
		await call.wait(1_500);
		expect(sent(call, a)).toEqual([]);
		await call.wait(500);
		expect([sent(call, a).length, b.words]).toEqual([1, []]);
		call.hands = (cards) => cards;
		await call.wait(1_500);
		await says(a, 'two');
		expect([b.words.at(-1), call.wanted.filter(({ from }) => from === a).length]).toEqual(['two', 2]);
	});

	test('a key that got lost is asked for, later when many are here', async () => {
		const { call, people } = await voices(8), [a, b, c] = people;
		call.speaks = (words, from, to) => (from === a && to === b ? null : words);
		const asks = () => call.said.filter(({ words }) => words.ask);
		for (let half = 0; half < 5; half++) { await says(a, `word ${half}`); await call.wait(500); }
		expect([asks(), b.words]).toEqual([[], []]);
		expect(b.lock!.view).toEqual({ state: 'waiting', who: 'user-1' });
		call.speaks = (words) => words;
		for (let half = 5; half < 8; half++) { await says(a, `word ${half}`); await call.wait(500); }
		expect([asks().map(({ from, to }) => [from, to]), b.words.at(-1), c.words.length]).toEqual([[[b, a.socket]], 'word 7', 8]);
		expect(b.lock!.view).toEqual({ state: 'locked' });
		for (let half = 8; half < 40; half++) { await says(a, `word ${half}`); await call.wait(500); }
		expect([asks().length, b.words.at(-1)]).toEqual([1, 'word 39']); // it is here, and nobody asks any more
	});

	test('a key that got lost is asked for, also when they say a word only now and then', async () => {
		const { call, people: [a, b] } = await voices(8);
		call.speaks = (words, from, to) => (from === a && to === b ? null : words);
		await says(a, 'one');
		await call.wait(2_500); // the word has waited for its key, and is given up
		call.speaks = (words) => words;
		await says(a, 'two');
		await call.wait(2_500);
		expect([call.said.filter(({ words }) => words.ask).map(({ from, to }) => [from, to]), b.words, b.lock!.view]).toEqual([[[b, a.socket]], ['two'], { state: 'locked' }]);
	});

	test('with very many people it takes longer until all keys are here, and so long nobody is said to be missing', async () => {
		const { call, people: [a] } = await voices(2);
		for (let more = 0; more < 90; more++) a.lock!.joined(`user-${100 + more}`, `their line ${more}`, true); // and their cards do not come
		await says(a, 'hello');
		await call.wait(20_000);
		expect(a.state).toBe('waiting');
		await call.wait(5_000);
		expect(a.state).toBe('missing');
	});

	test('words about pictures: the key goes to whoever shows one, and to nobody else', async () => {
		const { call, people: [a, b, c, d] } = await voices(4);
		b.send({ kind: 'video', seq: 3, payload: spoken('picture'), ended: true });
		await settled();
		call.said.length = call.wanted.length = 0;
		c.send({ kind: 'video', seq: 0, payload: '', ended: true, wants: 'less' });
		await settled();
		expect([call.said.map(({ from, to }) => [from, to]), call.wanted]).toEqual([[[c, b.socket]], []]); // their card came with their key
		expect([b.heard.at(-1), a.heard.length, d.heard.length]).toMatchObject([{ wants: 'less' }, 1, 1]);
	});

	test('who records says so to everybody, also who is silent and to who comes later', async () => {
		const { call, people: [a, b] } = await voices(2);
		lockOf(a).recordsNow(true);
		await settled();
		expect(b.records).toEqual([['user-1', true]]);
		await call.wait(60_000);
		const c = call.person('user-3', await device('c'));
		await c.enters();
		await call.wait(6_000);
		expect([c.records, c.words]).toEqual([[['user-1', true]], []]);
		lockOf(a).recordsNow(false);
		await settled();
		expect([b.records, c.records].map((one) => one.at(-1))).toEqual([['user-1', false], ['user-1', false]]);
		const { length } = call.pieces;
		await call.wait(20_000);
		expect(call.pieces.length).toBe(length);
	});
});

describe('a voice room with somebody who cannot lock it', () => {
	test('first the sign says so, then it is open; and a while after they have left it is locked again', async () => {
		const call = room(), drawn: (() => void)[] = [];
		const a = call.person('user-1', await device('a'), { drawing: () => new Promise<void>((done) => drawn.push(done)) }), b = call.person('user-2', await device('b'));
		const draw = async () => { await settled(); while (drawn.length) { drawn.splice(0).forEach((done) => done()); await settled(); } };
		for (const one of [a, b]) { const comes = one.enters(); await draw(); await comes; await draw(); }
		await says(a, 'locked');
		const tom = call.person('user-3', 'older');
		await tom.enters();
		await settled();
		expect(a.lock!.view).toEqual({ state: 'open', why: 'older-app', who: 'user-3' });
		await says(a, 'too early'); // the sign is not on the screen yet
		expect([tom.words.filter((word) => word.includes('early')), a.begun]).toEqual([[], 0]);
		await draw();
		await says(a, 'open');
		await says(tom, 'hi');
		expect([tom.words.at(-1), b.words.slice(-2), a.words, a.begun, b.begun]).toEqual(['open', ['open', 'hi'], ['hi'], 1, 1]);

		tom.leaves();
		await call.wait(9_500);
		await says(a, 'still open');
		expect([sent(call, a).at(-1)!.lock, a.lock!.view, b.lock!.view]).toEqual([undefined, { state: 'open', why: 'older-app', who: 'user-3' }, { state: 'open', why: 'older-app', who: 'user-3' }]);
		const closing = call.wait(1_000);
		await draw();
		await closing;
		await draw();
		await says(a, 'locked again');
		tom.hears(sent(call, a).at(-1));
		expect([b.words.at(-1), sent(call, a).at(-1)!.lock, states(a, b), a.begun]).toEqual(['locked again', 1, ['locked', 'locked'], 2]);
		expect(tom.words.slice(-2).join()).not.toContain('again');
	});

	test('they have left, and somebody new comes who can: then it is locked at once, for everybody', async () => {
		const { call, people: [a, b] } = await voices(2), tom = call.person('user-3', 'older');
		await tom.enters();
		await settled();
		tom.leaves();
		await call.wait(2_000);
		expect(states(a, b)).toEqual(['open', 'open']);
		const c = call.person('user-4', await device('c'));
		await c.enters();
		await settled();
		for (const one of [a, b, c]) await says(one, `of ${one.user}`);
		expect([states(a, b, c), c.words, a.words]).toEqual([['locked', 'locked', 'locked'], ['of user-1', 'of user-2'], ['of user-2', 'of user-4']]);
	});

	test('a device that can keep no key: it is open for everybody, and each reads why', async () => {
		const { call, people: [a, b] } = await voices(2), c = call.person('user-3', null);
		await c.enters();
		await settled();
		expect([a, b, c].map((one) => one.lock!.view)).toEqual([{ state: 'open', why: 'no-key-there', who: 'user-3' }, { state: 'open', why: 'no-key-there', who: 'user-3' }, { state: 'open', why: 'no-key-here' }]);
		await says(a, 'hello');
		await says(c, 'hi');
		expect([c.words, b.words]).toEqual([['hello'], ['hello', 'hi']]);
	});

	test('what the list of the server says counts: who is not in it any more, and who cannot lock it', async () => {
		const { call, people: [a, b, c] } = await voices(3);
		await says(a, 'one');
		lockOf(a).roster([['user-2', b.socket, true]]);
		await call.wait(10_500);
		await says(a, 'two');
		c.hears(sent(call, a).at(-1));
		await call.wait(3_000);
		expect([b.words, c.words, generationOf(kidOf(call, a))]).toEqual([['one', 'two'], ['one'], 1]);
		lockOf(a).roster([['user-2', b.socket, true], ['user-9', 'nine', null]]);
		await settled();
		expect(a.lock!.view).toEqual({ state: 'open', why: 'older-app', who: 'user-9' });
		// Or that the very same connection can do it now, or cannot do it any more.
		lockOf(a).roster([['user-2', b.socket, true], ['user-9', 'nine', true]]);
		await settled();
		expect(a.state).toBe('locked');
		lockOf(a).roster([['user-2', b.socket, false], ['user-9', 'nine', true]]);
		await settled();
		expect(a.lock!.view).toEqual({ state: 'open', why: 'no-key-there', who: 'user-2' });
	});

	test('over a new line nothing is locked before the server has said who is there', async () => {
		const { call, people: [a] } = await voices(1), tom = call.person('user-3', 'older'), c = call.person('user-4', await device('c'));
		await tom.enters();
		await settled();
		tom.leaves();
		a.leaves(true);
		await tom.enters(); // they are back, and the line here is still gone
		const { length } = a.views;
		await a.enters({ meanwhile: async () => { await c.enters(); await settled(); } });
		await settled();
		await says(a, 'hello');
		expect([a.views.slice(length).filter(({ state }) => state !== 'open'), a.state, tom.words]).toEqual([[], 'open', ['hello']]);
	});

	test('an older server: it is open', async () => {
		const call = room(), a = call.person('user-1', await device('a'));
		await a.enters({ told: () => undefined });
		expect(a.lock!.view).toEqual({ state: 'open', why: 'older-server' });
	});
});

describe('the people in a voice room', () => {
	test('the own line drops and comes back: nobody needs a new key, and who has left meanwhile reads nothing more', async () => {
		const { call, people: [a, b, c] } = await voices(3);
		await says(a, 'one');
		const before = keys(call).length;
		a.leaves(true);
		await call.wait(1_000);
		await a.enters();
		await settled();
		await says(a, 'two');
		// Who listens asks the server whose line it is now.
		expect([b.words, c.words, keys(call).length, call.wanted.slice(1)]).toEqual([['one', 'two'], ['one', 'two'], before, [{ from: b, of: [a.socket] }, { from: c, of: [a.socket] }]]);
		a.leaves(true);
		c.leaves();
		await call.wait(1_000);
		await a.enters();
		await call.wait(10_500);
		await says(a, 'three');
		c.hears(sent(call, a).at(-1));
		await call.wait(3_000);
		expect([b.words.at(-1), c.words]).toEqual(['three', ['one', 'two']]);
	});

	test('the own line drops while the keys go out: over the next one they go out at once', async () => {
		const { call, people: [a, b] } = await voices(2);
		await says(b, 'their card and their key are here');
		a.online = false; // the page does not know yet
		await says(a, 'one');
		a.leaves(true);
		await call.wait(500);
		await a.enters();
		await settled();
		await says(a, 'two');
		expect([keys(call, a, b).length, b.words]).toEqual([1, ['two']]);
	});

	test('the own line drops while the cards are on their way: over the next one they are asked for at once', async () => {
		const { call, people: [a, b] } = await voices(2);
		call.hands = () => null;
		a.says('one');
		await settled();
		a.leaves(true);
		await call.wait(500);
		call.hands = (cards) => cards;
		await a.enters();
		await settled();
		await says(a, 'two');
		expect([call.wanted.filter(({ from }) => from === a).length, b.words.at(-1)]).toEqual([2, 'two']);
	});

	test('somebody leaves and comes back over the same connection: they hear the others, and the others hear them', async () => {
		const { call, people: [a, b] } = await voices(2);
		await says(a, 'one');
		await says(b, 'yes');
		b.leaves();
		await call.wait(2_000);
		await b.enters({ socket: b.socket });
		await settled();
		await says(b, 'back');
		await says(a, 'two');
		expect([a.words, b.words]).toEqual([['yes', 'back'], ['one', 'two']]);
	});

	test('somebody begins anew over the same connection, and nobody has told that they had left: whoever speaks asks who it is now', async () => {
		const { call, people: [a, b] } = await voices(2), anew = call.person('user-2', b.identity);
		await says(a, 'one');
		await anew.enters({ socket: b.socket });
		await settled();
		await says(a, 'two');
		expect([b.words, anew.words, call.wanted.filter(({ from }) => from === a).map(({ of }) => of)]).toEqual([['one'], ['two'], [[b.socket], [b.socket]]]);
	});

	test('somebody comes while the server lets this device in: they are in the room, also when its list does not have them yet', async () => {
		const { call, people: [b] } = await voices(1), a = call.person('user-1', await device('a')), c = call.person('user-3', await device('c'));
		call.entered = () => {}; // and the whole list does not come so soon
		await a.enters({ meanwhile: async () => { await c.enters(); } });
		await settled();
		await says(a, 'hello');
		expect([b.words, c.words]).toEqual([['hello'], ['hello']]);
	});

	test('somebody was away for a moment, and long after that the next word is said: the same key still does, and they have it', async () => {
		const { call, people: [a, b] } = await voices(2);
		await says(a, 'one');
		await says(b, 'yes');
		b.leaves(true);
		await call.wait(1_000);
		await b.enters();
		await call.wait(500);
		call.now += 900_000;
		await call.wait(1_000);
		await says(a, 'two');
		await says(b, 'yes, yes');
		expect([b.words, a.words, keys(call).length, kidOf(call, a)]).toEqual([['one', 'two'], ['yes', 'yes, yes'], 2, 0]);
	});

	test('somebody is back with another device than the one that had the key: then there is a new one', async () => {
		const { call, people: [a, b] } = await voices(2), phone = call.person('user-2', await device('their phone'));
		await says(a, 'one');
		b.leaves(true);
		await phone.enters();
		for (let half = 0; half < 24; half++) { await says(a, `word ${half}`); await call.wait(500); }
		b.heard.length = 0;
		b.hears(sent(call, a).at(-1));
		await call.wait(3_000);
		expect([generationOf(kidOf(call, a)), b.words, phone.words[0], phone.words.length]).toEqual([1, [], 'word 1', 23]); // the first one went out while its card was on the way
	});

	test('somebody is moved here, and the server has no card of theirs yet: it is asked for again', async () => {
		const { call, people: [a] } = await voices(1), b = call.person('user-2', await device('b'));
		await b.enters();
		const { card } = b;
		b.card = null;
		call.speaks = (words, from) => (from === b ? null : words);
		for (let half = 0; half < 4; half++) { await says(a, 'hm'); await call.wait(500); }
		const asked = () => call.wanted.filter(({ from }) => from === a).length;
		expect([b.words, asked(), a.lock!.view]).toEqual([[], 1, { state: 'waiting', who: 'user-2' }]);
		b.card = card;
		await call.wait(1_500);
		await says(a, 'two');
		expect([b.words.at(-1), asked(), a.lock!.view]).toEqual(['two', 2, { state: 'locked' }]);
	});

	test('somebody is here with two devices: whoever speaks knows it, and says so', async () => {
		const { call, people: [a, b] } = await voices(2), more = call.person('user-2', await device('their phone'));
		await more.enters();
		await says(a, 'hello');
		expect([a.lock!.view, b.words, more.words]).toEqual([{ state: 'locked', twice: 'user-2' }, ['hello'], ['hello']]);
	});

	test('somebody is here with other keys than before: they are left out, and who speaks reads it', async () => {
		const call = room(), b = await device('of 2'), known = new Map([['user-2 of 2', { ...b.device, sign: 'another' }]]);
		const a = call.person('user-1', await device('a', { known })), theirs = call.person('user-2', b), c = call.person('user-3', await device('c'));
		for (const one of [a, theirs, c]) await one.enters();
		await says(c, 'from c');
		await says(a, 'from a');
		expect([a.lock!.view, c.lock!.view, theirs.words, c.words]).toEqual([{ state: 'left-out', who: 'user-2' }, { state: 'locked' }, ['from c'], ['from a']]);
	});

	test('where the person wants to be asked, a new device gets no key until they say yes, and who speaks reads it', async () => {
		const call = room(), a = call.person('user-1', await device('mine', { takesNew: false })), b = call.person('user-2', await device('b'));
		for (const one of [a, b]) await one.enters();
		await says(a, 'one');
		expect([a.lock!.view, b.words]).toEqual([{ state: 'new-device', who: 'user-2' }, []]);
		// What they say waits for the yes as well, and nobody asks them for a key that is here already.
		call.said.length = 0;
		for (let half = 0; half < 20; half++) { await says(b, `theirs ${half}`); await call.wait(500); }
		expect([a.words, call.said.filter(({ from }) => from === a)]).toEqual([[], []]);
		a.lock!.accept();
		await settled();
		await says(a, 'two');
		await says(b, 'theirs');
		expect([a.lock!.view, b.words, a.words.at(-1)]).toEqual([{ state: 'locked' }, ['two'], 'theirs']);
	});

	test('the server hands over a card that is not theirs: they get no key, and the one who speaks reads that something is missing', async () => {
		const { call, people: [a, b, c] } = await voices(3);
		call.hands = (cards) => ({ ...cards, [b.socket]: c.card });
		call.speaks = (words, from) => (from === b ? null : words);
		await says(a, 'hello');
		await call.wait(2_000);
		expect([b.words, c.words, a.lock!.view]).toEqual([[], ['hello'], { state: 'waiting', who: 'user-2' }]);
		await call.wait(14_000);
		expect(a.lock!.view).toEqual({ state: 'missing', who: 'user-2' });
	});

	test('who has left long ago is forgotten, and nothing of theirs can be played once more', async () => {
		const { call, people: [a, b, c] } = await voices(3);
		await says(c, 'from c');
		await says(a, 'from a');
		const old = sent(call, c), key = keys(call, c, a)[0].words;
		c.leaves();
		await call.wait(500);
		call.now += 600_000;
		await call.wait(1_000);
		expect([a, b].map((one) => one.lock!['devices'].size)).toEqual([1, 1]);
		a.heard.length = 0;
		lockOf(a).joined('user-3', c.socket, true);
		lockOf(a).heard('3', c.socket, key, c.card);
		for (const piece of old) a.hears(piece);
		await call.wait(3_000);
		expect(a.words).toEqual([]);
		// And what is said here from now on is not for them.
		lockOf(a).left('user-3', [c.socket]);
		await says(a, 'later');
		c.hears(sent(call, a).at(-1));
		await call.wait(3_000);
		expect([b.words.at(-1), c.words, generationOf(kidOf(call, a))]).toEqual(['later', ['from a'], 1]);
	});

	test('a direct connection: the cards of theirs are asked for first, and only a device in the room is let in', async () => {
		const { call, people: [a, b] } = await voices(2), offer = { type: 'offer', sdp: 'v=0' }, event = 'webrtc-offer:1';
		const signed = await b.lock!.signed(event, offer, 'user-1');
		expect(await a.lock!.takes(event, signed, 'user-2')).toBe(true);
		expect(call.wanted).toEqual([{ from: a, of: [b.socket] }]);
		expect(await a.lock!.takes(event, { ...signed, sdp: 'v=1' }, 'user-2')).toBe(false);
		expect(await a.lock!.takes(event, offer, 'user-2')).toBe(false);
		// Somebody whose device is not in the room: the wait for it ends.
		const other = await device('elsewhere'), hello = await makeHello(GROUP, 'user-2', other, (await b.lock!['start'])!.end.hello.call);
		const sig = await other.sign(descriptionText(GROUP, { user: 'user-2', hello }, `${event} to user-1`, offer, false));
		expect(await a.lock!.takes(event, { ...offer, lock: { hello, sig } }, 'user-2')).toBe(false);
		// In an open room as well.
		const tom = call.person('user-3', 'older'), c = call.person('user-4', await device('c'));
		for (const one of [tom, c]) await one.enters();
		await settled();
		expect(a.state).toBe('open');
		expect(await a.lock!.takes(event, await c.lock!.signed(event, offer, 'user-1'), 'user-4')).toBe(true);
		expect([await a.lock!.takes(event, offer, 'user-4'), await a.lock!.takes(event, offer, 'user-3')]).toEqual([false, true]);
	});

	test('a hundred people: what the one who speaks has to send', async () => {
		const { call, people } = await voices(100), [a] = people;
		await says(a, 'hello');
		for (const one of people.slice(1)) expect(one.words).toEqual(['hello']);
		const size = (list: unknown[]) => list.reduce<number>((sum, one) => sum + JSON.stringify(one).length, 0);
		const up = size(call.said.map(({ to, words }) => ({ [to]: words }))), down = size([...call.inside.values()].slice(1).map(({ card }) => card));
		expect(Math.max(...call.wanted.map(({ of }) => of.length))).toBe(16);
		expect([up / 99 < 480, down / 99 < 700]).toEqual([true, true]);
	}, 30_000);
});
