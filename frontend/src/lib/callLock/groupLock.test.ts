import { afterEach, describe, expect, test } from 'bun:test';
import { fromBase64, toBase64, utf8 } from './bytes';
import { descriptionText, type CallIdentity } from './callKeys';
import { generationOf } from './mine';
import { readHeader, writeHeader } from './sframe';
import { asked, device, settled, spoken, usedTwice } from './testCall';
import { Group, GROUP, Person } from './testGroup';
import type { LockView } from './callLock';

/** Who has which key of somebody: the number on what they sent last. */
const kidOf = (call: Group, from: Person): number => readHeader(fromBase64(call.pieces.findLast((piece) => piece.senderSocket === from.socket && piece.payload && piece.lock).payload)!)!.kid;
const states = (...people: Person[]) => people.map((one) => one.state);
const keysTo = (call: Group, to: Person, from?: Person) => call.said.filter((one) => one.to === to.socket && one.words.keys && (!from || one.from === from));
/** What the server has kept of what one of them sent. */
const from = (call: Group, { socket }: Person) => call.pieces.filter((piece) => piece.senderSocket === socket && piece.payload);

let calls: Group[] = [];
const group = (): Group => { const call = new Group(); calls.push(call); return call; };
/** One after the other comes in, each with a device of their own. */
async function trip(...users: string[]): Promise<{ call: Group; people: Person[] }> {
	const call = group(), people: Person[] = [];
	for (const user of users) {
		const one = call.person(user, await device(`of ${user} ${people.length}`));
		people.push(one);
		await one.enters();
		await settled();
	}
	return { call, people };
}
async function all(people: Person[], text: string): Promise<void> {
	for (const one of people) one.says(`${text} ${one.user}`);
	await settled();
}
const heard = (one: Person, text: string) => one.words.filter((word) => word.startsWith(text)).sort();
/** Somebody who has left is told who spoke, and is handed all of it. Then they get a moment: a piece waits until it is clear whose it is. */
async function stillListens(call: Group, one: Person, speaker: Person): Promise<void> {
	one.lock!.joined(speaker.user, speaker.socket, speaker.card);
	for (const piece of from(call, speaker)) one.hears(piece);
	await call.wait(1_000);
}

afterEach(() => {
	// Two pieces under the same number open each other, so this holds whatever a test has done.
	for (const call of calls) expect(call.twice).toEqual([]);
	expect(usedTwice.splice(0)).toEqual([]);
	// And whoever is given a key was on the screen before.
	for (const { people } of calls) for (const { user, diary } of people) {
		for (const [at, line] of diary.entries()) if (line.startsWith('gives ') && line !== `gives ${user}`) expect(diary.slice(0, at)).toContain(line.replace('gives', 'sees'));
	}
	calls = [];
});

describe('the call of a group', () => {
	test('is locked from the first word, and only those in it can read it', async () => {
		const { call, people } = await trip('user-1', 'user-2', 'user-3'), [a, b, c] = people;
		expect(states(a, b, c)).toEqual(['locked', 'locked', 'locked']);
		await all(people, 'hello from');
		expect(people.map((one) => heard(one, 'hello'))).toEqual([['hello from user-2', 'hello from user-3'], ['hello from user-1', 'hello from user-3'], ['hello from user-1', 'hello from user-2']]);
		expect(c.heard.find(({ userId }) => userId === '1')).toMatchObject({ sessionId: GROUP, senderSocket: a.socket, kind: 'audio', seq: 9 });
		expect(a.views).toEqual([{ state: 'alone' }, { state: 'waiting', who: 'user-2' }, { state: 'locked' }]);
		const open = JSON.stringify([call.pieces, call.said.map(({ words }) => words)]) + call.pieces.map(({ payload }) => atob(payload)).join('');
		for (const word of ['hello', 'from user']) expect(open).not.toContain(word);
		expect(people.map((one) => one.begun)).toEqual([0, 0, 0]);
	});

	test('the sign does not change for a moment while somebody comes, and says so when it takes longer', async () => {
		const { call, people: [a, b] } = await trip('user-1', 'user-2'), c = call.person('user-3', await device('c'));
		const before = a.views.length;
		call.speaks = (words, from) => (from === c ? null : words);
		await c.enters();
		await call.wait(1_000);
		expect([a.views.length, a.state, b.state]).toEqual([before, 'locked', 'locked']);
		await call.wait(1_000);
		expect(a.lock!.view).toEqual({ state: 'waiting', who: 'user-3' });
		call.speaks = (words) => words;
		await call.wait(3_000);
		expect(states(a, b, c)).toEqual(['locked', 'locked', 'locked']);
	});

	test('who comes later hears nothing of before, also when the server hands it over', async () => {
		const { call, people } = await trip('user-1', 'user-2'), [a, b] = people;
		await all(people, 'before');
		const before = [...from(call, a), ...from(call, b)], c = call.person('user-3', await device('c'));
		await c.enters();
		for (const piece of before) c.hears(piece);
		await settled();
		await all([...people, c], 'after');
		for (const piece of before) c.hears(piece);
		await call.wait(3_000);
		expect(c.words.sort()).toEqual(['after user-1', 'after user-2']);
		expect([heard(a, 'after'), heard(b, 'after')]).toEqual([['after user-2', 'after user-3'], ['after user-1', 'after user-3']]);
		// A step on is enough for that. The two who were there before got no word about it.
		expect([keysTo(call, b, a).length, keysTo(call, a, b).length]).toEqual([1, 1]);
		expect([kidOf(call, a), kidOf(call, b)]).toEqual([1, 1]);
	});

	test('the one who has just come hears everybody from how their sound began', async () => {
		const { call, people } = await trip('user-1', 'user-2'), [a, b] = people;
		for (const [seq, text] of ['head', 'tags'].entries()) a.send({ seq, payload: spoken(`voice ${text}`) });
		for (const [seq, text] of ['head', 'tags'].entries()) a.send({ seq, source: 'screen', payload: spoken(`film ${text}`) });
		b.send({ seq: 0, payload: spoken('old head') });
		b.send({ seq: 1, payload: spoken('old tags') });
		b.send({ seq: 0, payload: spoken('new head') }); // it began anew: another microphone
		b.send({ seq: 1, payload: spoken('new tags') });
		a.send({ seq: 2, payload: spoken('said before') });
		await settled();
		const c = call.person('user-3', await device('c'));
		await c.enters();
		await settled();
		a.send({ seq: 3, payload: spoken('said now') });
		await call.wait(3_000);
		const of = (one: Person) => c.heard.filter(({ senderSocket }) => senderSocket === one.socket).map(({ payload }) => atob(payload!));
		expect([of(a), of(b)]).toEqual([['voice head', 'voice tags', 'film head', 'film tags', 'said now'], ['new head', 'new tags']]);
		expect(c.heard.find(({ source }) => source)).toMatchObject({ kind: 'audio', source: 'screen', seq: 0, userId: '1', senderSocket: a.socket });
	});

	test('who is gone again before their key is ready gets none, and a word of theirs that comes late brings nobody back', async () => {
		const { call, people: [a, b] } = await trip('user-1', 'user-2'), c = call.person('user-3', await device('c')), card = await c.lock!.card() as string;
		a.lock!.joined('user-3', 'c', card);
		a.lock!.left('user-3', ['c']);
		await settled();
		b.leaves();
		const { length } = call.said;
		for (const [user, socket, one] of [['2', b.socket, b.card], ['3', 'c', card]]) a.lock!.heard(String(user), String(socket), { hello: JSON.parse(String(one)).hello, ask: 1 });
		await call.wait(4_000);
		expect([call.said.length, call.said.filter(({ to }) => to === 'c'), a.lock!.view]).toEqual([length, [], { state: 'alone' }]);
	});

	test('who has hung up cannot open what is said from then on, whatever the server hands them', async () => {
		const { call, people } = await trip('user-1', 'user-2', 'user-3'), [a, b, c] = people;
		await all(people, 'with you');
		c.leaves();
		await settled();
		await all([a, b], 'about you');
		for (const one of [a, b]) for (const piece of from(call, one)) c.hears(piece);
		await call.wait(3_000);
		for (const one of [a, b]) for (const piece of from(call, one)) c.hears(piece);
		await settled();
		expect(heard(c, 'about')).toEqual([]);
		expect([heard(a, 'about'), heard(b, 'about')]).toEqual([['about you user-2'], ['about you user-1']]);
		expect([generationOf(kidOf(call, a)), generationOf(kidOf(call, b))]).toEqual([1, 1]);
		expect(call.said.filter(({ to, words }) => to === c.socket && words.keys?.kid >= 16)).toEqual([]);
	});

	test('a line that drops and is back in a moment costs nobody a new key', async () => {
		const { call, people } = await trip('user-1', 'user-2', 'user-3'), [a, b, c] = people;
		for (const [seq, text] of ['head', 'tags'].entries()) a.send({ seq, payload: spoken(text) });
		await settled();
		const before = call.said.filter(({ words }) => words.keys).length;
		c.leaves(true);
		await call.wait(4_000);
		await all([a, b], 'meanwhile');
		c.heard.length = 0;
		await c.enters();
		await settled();
		await all(people, 'again');
		expect(call.said.filter(({ words }) => words.keys).length).toBe(before);
		expect(c.words.sort()).toEqual(['again user-1', 'again user-2', 'head', 'tags']);
		expect([heard(a, 'again'), heard(b, 'again')]).toEqual([['again user-2', 'again user-3'], ['again user-1', 'again user-3']]);
		await call.wait(6_000);
		expect([generationOf(kidOf(call, a)), states(a, b, c)]).toEqual([0, ['locked', 'locked', 'locked']]);
		expect(c.views.filter(({ state }) => state !== 'locked' && state !== 'waiting')).toEqual([]);
	});

	test('a line that stays away: until then what is said may be read there, and from then on not', async () => {
		const { call, people } = await trip('user-1', 'user-2', 'user-3', 'user-4'), [a, b, c, d] = people;
		c.leaves(true);
		await call.wait(3_000);
		d.leaves(true); // one more, a little later, puts nothing off
		await call.wait(1_500);
		await all([a, b], 'soon');
		await call.wait(1_000);
		await all([a, b], 'later');
		for (const one of [a, b]) for (const piece of from(call, one)) c.hears(piece);
		await settled();
		expect([heard(c, 'soon').length, heard(c, 'later')]).toEqual([2, []]);
		// Back in the end, with the keys it has of itself and the new ones of the others.
		c.heard.length = 0;
		await c.enters();
		await settled();
		await all([a, b, c], 'back');
		expect([heard(a, 'back'), heard(b, 'back'), c.words.sort()]).toEqual([['back user-2', 'back user-3'], ['back user-1', 'back user-3'], ['back user-1', 'back user-2']]);
		expect([generationOf(kidOf(call, c)), generationOf(kidOf(call, a))]).toEqual([0, 1]);
	});

	test('while the own line was away somebody left: the first word after that is not for them', async () => {
		const { call, people: [a, b, c] } = await trip('user-1', 'user-2', 'user-3');
		a.leaves(true);
		await call.wait(1_000);
		c.leaves();
		await call.wait(1_000);
		await a.enters();
		await call.wait(5_500);
		await all([a, b], 'now');
		const spoke = generationOf(kidOf(call, a));
		await stillListens(call, c, a);
		expect([heard(c, 'now'), heard(b, 'now'), spoke]).toEqual([[], ['now user-1'], 1]);
	});

	test('somebody stays away while the own line is gone as well: nothing that is said after that is for them', async () => {
		const { call, people: [a, b, c] } = await trip('user-1', 'user-2', 'user-3');
		c.leaves(true);
		await call.wait(1_000);
		a.leaves(true);
		await call.wait(10_000);
		await a.enters();
		await all([a], 'now'); // before the clock has moved
		await stillListens(call, c, a);
		expect([heard(c, 'now'), heard(b, 'now')]).toEqual([[], ['now user-1']]);
	});

	test('what was still on its way from somebody who has left brings nobody back', async () => {
		const { call, people: [a, , c] } = await trip('user-1', 'user-2', 'user-3');
		await all([c], 'bye');
		c.leaves();
		a.hears(from(call, c)[0]);
		await call.wait(4_000);
		expect([a.lock!.view, keysTo(call, c, a).length, call.said.filter(({ words }) => words.ask)]).toEqual([{ state: 'locked' }, 1, []]);
	});

	test('over a new line this device says nothing before it is let in, whoever leaves meanwhile', async () => {
		const { call, people: [a, b, c, d] } = await trip('user-1', 'user-2', 'user-3', 'user-4'), said: object[] = [];
		c.leaves(true);
		await call.wait(1_000);
		a.leaves(true);
		a.lock!.arrives({ say: (to) => { said.push(to); return true; } });
		await call.wait(4_500);
		a.lock!.left('user-4', [d.socket]);
		await call.wait(1_000);
		expect(said).toEqual([]);
		d.leaves();
		await a.enters();
		await call.wait(1_000);
		await all([a, b], 'now');
		for (const one of [c, d]) await stillListens(call, one, a);
		expect([b, c, d].map((one) => heard(one, 'now'))).toEqual([['now user-1'], [], []]);
	});

	test('a new connection while the one before still stands: that is one device, and the end of the old one changes nothing', async () => {
		const { call, people: [a, b] } = await trip('user-1', 'user-2'), before = { socket: b.socket, line: b.line! };
		await b.enters();
		await settled();
		expect([call.inside.size, a.lock!.view, b.lock!.view]).toEqual([3, { state: 'locked' }, { state: 'locked' }]);
		call.inside.delete(before.socket);
		a.lock!.left('user-2', [before.socket], true);
		b.lock!.left('user-2', [before.socket], true);
		b.lock!.drops(before.line);
		await call.wait(6_000);
		const c = call.person('user-3', await device('c'));
		await c.enters();
		await settled();
		await all([a, b, c], 'hello');
		expect([a, b, c].map((one) => heard(one, 'hello').length)).toEqual([2, 2, 2]);
		expect([a, b, c].map((one) => one.lock!.view)).toEqual([a, b, c].map(() => ({ state: 'locked' })));
		expect([generationOf(kidOf(call, a)), b.diary.includes('sees user-2')]).toEqual([0, false]);
	});

	test('everybody has to come back: the server was started anew', async () => {
		const { call, people } = await trip('user-1', 'user-2', 'user-3');
		const before = call.said.filter(({ words }) => words.keys).length;
		call.inside.clear();
		for (const one of people) { one.online = false; one.lock!.drops(one.line!); }
		await call.wait(2_000);
		for (const one of people) { await one.enters(); await call.wait(1_000); }
		await call.wait(6_000);
		await all(people, 'here');
		expect(people.map((one) => heard(one, 'here').length)).toEqual([2, 2, 2]);
		expect([call.said.filter(({ words }) => words.keys).length, states(...people)]).toEqual([before, ['locked', 'locked', 'locked']]);
	});

	test('hung up, and called again over the same connection: that is another call, with other keys', async () => {
		const { call, people: [a, b, c] } = await trip('user-1', 'user-2', 'user-3'), { socket } = c;
		let before = c;
		for (const told of [true, false]) {
			if (told) before.leaves(); else { call.inside.delete(socket); before.online = false; } // and where nobody has told that they left
			const again = call.person('user-3', before.identity);
			await again.enters({ socket });
			await settled();
			await call.wait(1_000);
			await all([a, b, again], `again ${told}`);
			expect([a, b, again].map((one) => heard(one, `again ${told}`).length)).toEqual([2, 2, 2]);
			for (const piece of from(call, a)) before.hears(piece);
			await settled();
			expect(heard(before, `again ${told}`)).toEqual([]);
			before = again;
		}
		expect(states(a, b)).toEqual(['locked', 'locked']);
	});

	test('how the sound of somebody began who has hung up puts nobody on the screen', async () => {
		const { call, people } = await trip('user-1', 'user-2', 'user-3'), [a, b, c] = people;
		c.send({ seq: 0, payload: spoken('head') });
		c.send({ seq: 1, payload: spoken('tags') });
		await settled();
		c.leaves();
		const d = call.person('user-4', await device('d'));
		await d.enters();
		await call.wait(20_000);
		expect([d.lock!.view, d.diary.filter((line) => line.startsWith('sees'))]).toEqual([{ state: 'locked' }, ['sees user-1', 'sees user-2']]);
		expect(states(a, b)).toEqual(['locked', 'locked']);
	});

	test('how a sound began may be here before the word about whose it is', async () => {
		const { call, people: [a] } = await trip('user-1'), b = call.person('user-2', await device('b')), joined = a.lock!.joined.bind(a.lock), later: (() => void)[] = [];
		a.lock!.joined = (...who) => { later.push(() => joined(...who)); };
		call.speaks = () => null;
		await b.enters();
		for (const [seq, text] of ['head', 'tags'].entries()) b.send({ seq, payload: spoken(text) });
		await settled();
		expect([a.lock!.view, a.words]).toEqual([{ state: 'alone' }, []]);
		call.speaks = (words) => words;
		for (const tell of later) tell();
		await call.wait(4_000);
		expect([a.words, a.lock!.view]).toEqual([['head', 'tags'], { state: 'locked' }]);
	});

	test('many come and go: after so many steps there is a new key, and everybody hears everybody', async () => {
		const { call, people: [a, b] } = await trip('user-1', 'user-2');
		for (const [seq, text] of ['head', 'tags'].entries()) a.send({ seq, payload: spoken(text) });
		for (let one = 3; one < 21; one++) {
			a.says(`before ${one}`);
			const more = call.person(`user-${one}`, await device(`x${one}`));
			await more.enters();
			await settled();
			a.says(`to ${one}`);
			await settled();
			expect(more.words).toEqual(['head', 'tags', `to ${one}`]);
		}
		expect(heard(b, 'to').length).toBe(18);
		expect(generationOf(kidOf(call, a))).toBe(1);
		await call.wait(2_000);
		expect(call.people.every((one) => one.state === 'locked')).toBe(true);
	});

	test('somebody with two devices: both hear the call, and everybody is told', async () => {
		const { call, people: [a, b] } = await trip('user-1', 'user-2'), second = call.person('user-2', await device('phone'));
		await second.enters();
		await settled();
		await all([a, b, second], 'to all');
		expect([a, b, second].map((one) => heard(one, 'to all').length)).toEqual([2, 2, 2]);
		expect([a, b, second].map((one) => one.lock!.view)).toEqual([a, b, second].map(() => ({ state: 'locked', twice: 'user-2' })));
		await call.wait(500);
		expect([a, b, second].map(({ diary }) => diary.includes('sees user-2'))).toEqual([true, false, false]); // nobody stands beside themselves
		// One of them goes: that is no reason to take the person off the screen, but to make new keys.
		second.leaves();
		await call.wait(500);
		await all([a, b], 'without it');
		for (const piece of from(call, a)) second.hears(piece);
		await settled();
		expect([heard(second, 'without'), heard(b, 'without').length, a.lock!.view]).toEqual([[], 1, { state: 'locked' }]);
	});

	test('that somebody records comes through the lock, and ends with the last of their devices that does', async () => {
		const { call, people: [a, b] } = await trip('user-1', 'user-2'), phone = call.person('user-2', await device('phone'));
		await phone.enters();
		b.lock!.recordsNow(true);
		phone.lock!.recordsNow(true);
		await settled();
		expect(a.records).toEqual([['user-2', true]]);
		expect(JSON.stringify(call.pieces)).not.toContain('record');
		const { length } = call.pieces;
		b.lock!.recordsNow(true); // that is known already
		await settled();
		expect(call.pieces.length).toBe(length);
		phone.leaves(true);
		await settled();
		expect(a.records.length).toBe(1);
		b.lock!.recordsNow(false);
		await settled();
		b.lock!.recordsNow(true);
		await settled();
		b.leaves();
		expect(a.records).toEqual([['user-2', true], ['user-2', false], ['user-2', true], ['user-2', false]]);
		const c = call.person('user-3', await device('c'));
		await c.enters();
		c.lock!.recordsNow(true);
		await settled();
		a.lock!.end();
		expect(a.records.slice(4)).toEqual([['user-3', true], ['user-3', false]]);
	});

	test('a key may be here before it is clear whose it is, and nobody has to ask for it again', async () => {
		const { call, people: [a] } = await trip('user-1'), b = call.person('user-2', await device('b'));
		await b.enters({ meanwhile: settled });
		await settled();
		await all([a], 'hello');
		expect([keysTo(call, b, a).length, b.state, b.words, call.said.filter(({ words }) => words.ask)]).toEqual([1, 'locked', ['hello user-1'], []]);
	});

	test('what is being locked while the line changes does not go out over the new one', async () => {
		const { call, people: [a] } = await trip('user-1'), b = call.person('user-2', await device('b')), said: object[] = [];
		const identity = a.identity as CallIdentity, { sign } = identity;
		identity.sign = async (...all) => { identity.sign = sign; a.lock!.arrives({ say: (to) => { said.push(to); return true; } }); return sign(...all); };
		await b.enters();
		await settled();
		expect([said, keysTo(call, b, a)]).toEqual([[], []]);
		await a.lock!.with([['user-2', b.socket, b.card]]);
		expect(said.length).toBe(1);
	});

	test('what comes before the server has said who is in the call is not lost', async () => {
		const { call, people } = await trip('user-1', 'user-2'), [a, b] = people, c = call.person('user-3', await device('c')), d = call.person('user-4', await device('d'));
		// While c waits for its answer, b hangs up, a does too and calls again over the same connection, and d comes in.
		const lock = c.lock!, card = c.card = await lock.card();
		c.socket = 'c';
		c.online = true;
		const line = { say: (to: any) => { call.say(to, c); return true; } };
		lock.arrives(line);
		const list = [...call.inside.values()].map((one) => [one.user, one.socket, one.card]);
		for (const one of [a, b]) one.lock!.joined('user-3', 'c', card);
		call.inside.set('c', c);
		await settled(); // their keys are here already
		b.leaves();
		a.leaves();
		const again = call.person('user-1', a.identity);
		await again.enters({ socket: a.socket });
		await d.enters();
		await settled();
		await lock.with(list);
		c.listens();
		await settled();
		await all([again, c, d], 'hello');
		expect([again, c, d].map((one) => heard(one, 'hello').length)).toEqual([2, 2, 2]);
		expect([c.state, people.length, c.words.length]).toEqual(['locked', 2, 2]);
		expect(keysTo(call, b, c)).toEqual([]);
	});
});

describe('somebody in it who cannot lock it', () => {
	test('the call is open and says because of whom, for everybody who comes later too', async () => {
		for (const [identity, why] of [['older', 'older-app'], [null, 'no-key-there']] as const) {
			const call = group(), tom = call.person('user-9', identity), a = call.person('user-1', await device('a')), b = call.person('user-2', await device('b'));
			for (const one of [tom, a, b]) { await one.enters(); await settled(); }
			expect([a, b].map((one) => one.lock!.view)).toEqual([a, b].map(() => ({ state: 'open', why, who: 'user-9' })));
			if (!identity) expect([tom.card, tom.lock!.view]).toEqual([false, { state: 'open', why: 'no-key-here' }]);
			await all([tom, a, b], 'openly');
			expect([tom, a, b].map((one) => heard(one, 'openly').length)).toEqual([2, 2, 2]);
			expect(call.pieces.every(({ lock }) => lock === undefined)).toBe(true);
			await call.wait(4_000); // and nobody asks for a key that nobody hands out
			expect(call.said).toEqual([]);
		}
	});

	test('who waits for the word that lets them in hands out no key, because the others would lock the call for it', async () => {
		const call = group(), tom = call.person('user-9', 'older'), a = call.person('user-1', await device('a')), b = call.person('user-2', await device('b'));
		await tom.enters();
		await a.enters({ meanwhile: async () => { await b.enters(); await settled(); } });
		await settled();
		await all([a, b], 'openly');
		expect([call.said, states(a, b), heard(tom, 'openly').length]).toEqual([[], ['open', 'open'], 2]);
	});

	test('no open piece goes out before the sign says so', async () => {
		let drawn = () => {};
		const call = group(), tom = call.person('user-9', 'older'), a = call.person('user-1', await device('a'), { drawing: () => new Promise<void>((done) => { drawn = done; }) });
		await tom.enters();
		const comes = a.enters();
		await settled();
		expect(a.state).toBe('open');
		a.listens();
		a.says('too early');
		await settled();
		expect(call.pieces).toEqual([]);
		drawn();
		await comes;
		a.says('now');
		expect(tom.words).toEqual(['now']);
	});

	test('some time after the last of them has left it locks itself, and never opens again', async () => {
		const call = group(), tom = call.person('user-9', 'older'), tim = call.person('user-8', null), a = call.person('user-1', await device('a')), b = call.person('user-2', await device('b'));
		for (const one of [tom, tim, a, b]) { await one.enters(); await settled(); }
		tom.leaves(true);
		await call.wait(50_000);
		expect(a.lock!.view).toEqual({ state: 'open', why: 'no-key-there', who: 'user-8' });
		tim.leaves();
		await call.wait(40_000);
		// The line of whoever cannot lock it may only have dropped: then everything is as it was.
		expect(a.lock!.view).toEqual({ state: 'open', why: 'no-key-there', who: 'user-8' });
		await tom.enters();
		await call.wait(50_000);
		await all([tom, a, b], 'still open');
		expect([tom, a, b].map((one) => heard(one, 'still').length)).toEqual([2, 2, 2]);
		tom.leaves();
		await call.wait(44_000);
		expect(states(a, b)).toEqual(['open', 'open']);
		await call.wait(3_000);
		expect([a, b].map((one) => [one.state, one.begun])).toEqual([['locked', 1], ['locked', 1]]);
		const before = call.pieces.length;
		await all([a, b], 'among us');
		expect([heard(a, 'among').length, heard(b, 'among').length]).toEqual([1, 1]);
		expect(call.pieces.slice(before).every(({ lock }) => lock === 1)).toBe(true);
		// Whatever the server says now.
		a.lock!.joined('user-9', 'x', null);
		b.leaves(true);
		await b.enters({ told: (list) => [...list, ['user-9', 'x', null]] });
		await call.wait(1_000);
		a.leaves(true);
		await a.enters({ told: () => undefined });
		await call.wait(50_000);
		expect([...a.views, ...b.views].slice(-3).some(({ state }) => state === 'open')).toBe(false);
		expect(call.pieces.slice(before).every(({ lock }) => lock)).toBe(true);
	});

	test('it does so for somebody alone as well, and then it stays like that', async () => {
		const call = group(), tom = call.person('user-9', 'older'), a = call.person('user-1', await device('a'));
		for (const one of [tom, a]) await one.enters();
		tom.leaves();
		await call.wait(46_000);
		expect(a.state).toBe('alone');
		a.leaves(true);
		await a.enters({ told: () => [['user-9', 'x', null]] });
		a.says('hello');
		await settled();
		expect([a.views.at(-1), call.pieces.every(({ lock }) => lock)]).toEqual([{ state: 'missing', who: 'user-9' }, true]);
	});

	test('but not when somebody else like that has come at the very moment', async () => {
		const call = group(), tom = call.person('user-9', 'older'), a = call.person('user-1', await device('a'));
		for (const one of [tom, a]) await one.enters();
		tom.leaves();
		await call.wait(500);
		call.now += 45_000;
		a.lock!.tick();
		a.lock!.joined('user-8', 'y', null);
		await settled();
		expect(a.lock!.view).toEqual({ state: 'open', why: 'older-app', who: 'user-8' });
	});

	test('how the sounds began in the open is not said once more under the lock: they begin anew', async () => {
		const call = group(), tom = call.person('user-9', 'older'), a = call.person('user-1', await device('a')), b = call.person('user-2', await device('b'));
		for (const one of [tom, a, b]) { await one.enters(); await settled(); }
		for (const [seq, text] of ['head', 'tags'].entries()) a.send({ seq, payload: spoken(text) });
		tom.leaves();
		await call.wait(46_000);
		expect([states(a, b), a.begun, call.said.filter(({ words }) => words.begins)]).toEqual([['locked', 'locked'], 1, []]);
	});

	test('the first who locks it takes the others along', async () => {
		const call = group(), tom = call.person('user-9', 'older'), a = call.person('user-1', await device('a')), b = call.person('user-2', await device('b'));
		for (const one of [tom, a]) await one.enters();
		await settled();
		tom.leaves();
		await call.wait(20_000);
		await b.enters({ open: true }); // the server holds the door open for him, so b does not know of whom
		await settled();
		expect([b.lock!.view, a.state]).toEqual([{ state: 'open', why: 'older-app' }, 'open']);
		await call.wait(25_500);
		await settled();
		expect(states(a, b)).toEqual(['locked', 'locked']);
		await all([a, b], 'so');
		expect([heard(a, 'so').length, heard(b, 'so').length]).toEqual([1, 1]);
	});

	test('where this group was locked before, nothing goes out until the person says so', async () => {
		const call = group(), tom = call.person('user-9', 'older'), a = call.person('user-1', await device('a'), { lockedBefore: true });
		await tom.enters();
		tom.send({ seq: 0, payload: spoken('head') });
		tom.send({ seq: 1, payload: spoken('tags') });
		await a.enters();
		tom.says('hello?');
		a.says('no');
		await settled();
		expect([a.lock!.view, a.words, tom.words]).toEqual([{ state: 'ask', why: 'older-app', who: 'user-9' }, [], []]);
		a.lock!.talkAnyway();
		await settled();
		a.says('yes');
		expect([a.lock!.view, a.words, tom.words, a.begun]).toEqual([{ state: 'open', why: 'older-app', who: 'user-9' }, ['head', 'tags'], ['yes'], 1]);
	});

	test('after the end it shows nothing any more, and nothing goes out', async () => {
		const call = group(), tom = call.person('user-9', 'older'), a = call.person('user-1', await device('a'), { lockedBefore: true });
		for (const one of [tom, a]) await one.enters();
		const { length } = a.views;
		a.lock!.end();
		a.lock!.talkAnyway();
		a.says('hello');
		await call.wait(1_000);
		expect([a.views.length, tom.words, call.said]).toEqual([length, [], []]);
	});

	test('a server that is older does not say who is there: then it is open', async () => {
		const call = group(), a = call.person('user-1', await device('a')), b = call.person('user-2', await device('b'));
		await a.enters({ told: () => undefined });
		await b.enters({ told: () => undefined });
		await settled();
		await all([a, b], 'hello');
		expect([a.lock!.view, heard(a, 'hello'), heard(b, 'hello')]).toEqual([{ state: 'open', why: 'older-server' }, ['hello user-2'], ['hello user-1']]);
		// It is the newest one from now on.
		call.inside.clear();
		for (const one of [a, b]) { await one.enters(); await settled(); }
		await all([a, b], 'better');
		expect([states(a, b), heard(a, 'better'), heard(b, 'better')]).toEqual([['locked', 'locked'], ['better user-2'], ['better user-1']]);
	});
});

describe('a server that cheats', () => {
	test('cannot open a call in which somebody can lock it', async () => {
		const { call, people: [a, b] } = await trip('user-1', 'user-2');
		a.lock!.joined('user-9', 'x', null);
		a.lock!.joined('user-8', 'y', false);
		a.lock!.joined('user-1', 'z', null);
		a.hears({ sessionId: GROUP, userId: '9', senderSocket: 'x', kind: 'audio', seq: 9, payload: spoken('hello') });
		for (const told of [(list: any[]) => [...list, ['user-9', 'x', null]], () => undefined, () => [['user-9', 'x', null]], () => 'what?', () => [null, 7, ['user-9'], [7, 7, 7]]]) {
			a.leaves(true);
			await a.enters({ told });
			await call.wait(1_000);
			a.says('hello');
		}
		await settled();
		expect([a.views.some(({ state }) => state === 'open'), a.words.length, call.pieces.every(({ lock }) => lock)]).toEqual([false, 0, true]);
		// Before anybody was there, it may.
		const c = group().person('user-3', await device('c'));
		await c.enters();
		await c.enters({ told: () => [['user-9', 'x', null]] });
		expect([c.state, b.state]).toEqual(['open', 'locked']);
	});

	test('cannot change a piece, play it twice, or say that somebody else has sent it', async () => {
		const { call, people } = await trip('user-1', 'user-2', 'user-3'), [a, b] = people;
		const changes: ((piece: any) => any)[] = [
			(piece) => ({ ...piece, seq: 10 }), (piece) => ({ ...piece, kind: 'video' }), (piece) => ({ ...piece, source: 'screen' }), (piece) => ({ ...piece, lock: undefined }),
			(piece) => ({ ...piece, userId: '3' }), (piece) => ({ ...piece, senderSocket: people[2].socket }), (piece) => ({ ...piece, userId: '3', senderSocket: people[2].socket }),
			(piece) => ({ ...piece, payload: btoa(atob(piece.payload).replace(/.$/s, (last) => String.fromCharCode(last.charCodeAt(0) ^ 1))) })
		];
		for (const change of changes) {
			call.passes = (piece, _, to) => (to === b ? change(piece) : piece);
			a.says('hello');
			await settled();
		}
		expect(b.words).toEqual([]);
		call.passes = (piece) => piece;
		a.says('once');
		await settled();
		for (const piece of from(call, a)) { b.hears(piece); a.hears({ ...piece, userId: '2', senderSocket: b.socket }); }
		// Nor over the next connection, when the keys stay.
		b.leaves(true);
		await b.enters();
		await settled();
		for (const piece of from(call, a).slice(-1)) b.hears(piece);
		await settled();
		expect(b.words.filter((word) => word === 'once').length).toBe(1);
		expect(a.words).toEqual([]);
	});

	test('cannot go back to a key that somebody has who left', async () => {
		const { call, people } = await trip('user-1', 'user-2', 'user-3'), [a, b, c] = people;
		const old = keysTo(call, b, a)[0];
		c.leaves();
		await settled();
		b.lock!.heard('1', a.socket, old.words);
		await call.wait(1_000);
		// Something that was on its way still counts, and after some seconds it does not.
		call.passes = () => null;
		a.says('new');
		await settled();
		const sealedLate = async () => { const { sealPiece } = await import('./callPieces'), lock = a.lock as any, mine = await lock.start;
			const { frameKey } = await import('./sframe'), secret = (b.lock as any).devices.values().next().value.bases.get(0)?.secret;
			return secret && sealPiece({ sessionId: GROUP, kind: 'audio', seq: 9, payload: spoken('made up') }, { session: GROUP, user: 'user-1', device: mine.end.hello.device }, { key: await frameKey(secret, 0, 'encrypt'), next: 500 }); };
		const made = await sealedLate();
		await call.wait(6_000);
		expect(await sealedLate()).toBeUndefined();
		b.hears({ ...made, userId: '1', senderSocket: a.socket });
		b.lock!.heard('1', a.socket, old.words);
		await call.wait(500);
		b.hears({ ...made, userId: '1', senderSocket: a.socket });
		await settled();
		expect(heard(b, 'made')).toEqual([]);
		expect(generationOf(kidOf(call, a))).toBe(1);
	});

	test('cannot make this device work without end', async () => {
		const { call, people: [a, b] } = await trip('user-1', 'user-2'), { words } = keysTo(call, a, b)[0];
		/** How often one of the browser's functions is asked for while this happens. */
		const costs = async (what: string, happens: () => unknown) => { const before = asked[what] ?? 0; happens(); await settled(); return asked[what] - before; };
		// Words about keys: as many as can have a reason, and the next one only when these are through.
		const many = () => { for (let at = 1; at <= 50; at++) a.lock!.heard('2', b.socket, { keys: { ...words.keys, kid: 16 * at } }); };
		expect([await costs('verify', many), await costs('verify', many)]).toEqual([8, 8]);
		// Pieces under steps that nobody has taken: each is worked out once.
		const made = (kid: number) => ({ sessionId: GROUP, userId: '2', senderSocket: b.socket, kind: 'audio', seq: 9, lock: 1, payload: toBase64(Uint8Array.from([...writeHeader(kid, 1), ...new Uint8Array(20)])) });
		const steps = () => { for (let at = 0; at < 40; at++) a.hears(made(3)); };
		expect([await costs('deriveBits', steps), await costs('deriveBits', steps)]).toEqual([3 + 2, 0]);
		await all([a, b], 'still');
		expect([heard(a, 'still').length, heard(b, 'still').length]).toEqual([1, 1]);
		// Devices: more than anybody has, one after the other. Whoever comes after that gets no key, and the sign says so.
		const identity = await device('many'), { makeHello } = await import('./callKeys');
		for (let at = 0; at < 511; at++) {
			a.lock!.joined('user-3', 'x', JSON.stringify({ hello: await makeHello(GROUP, 'user-3', identity, String(at).padStart(88, 'A')) }));
			a.lock!.left('user-3', ['x']);
		}
		const c = call.person('user-4', await device('c'));
		await c.enters();
		await call.wait(2_000);
		expect([keysTo(call, c, a), a.lock!.view]).toEqual([[], { state: 'waiting', who: 'user-4' }]);
	});

	test('cannot put a device into the call whose word about itself is not its own', async () => {
		const { call, people: [a, b] } = await trip('user-1', 'user-2'), { hello } = JSON.parse(b.card as string);
		const stranger = JSON.parse(await call.person('user-3', await device('stranger')).lock!.card() as string).hello;
		const before = call.said.length, cards: [string, unknown][] = [
			['user-4', { hello }], // another person's
			['user-3', { hello: { ...stranger, call: hello.call } }], ['user-3', { hello: { ...stranger, enc: hello.enc } }], // put together
			['user-3', { hello: null }], ['user-3', {}], ['user-3', 7]
		];
		for (const [at, [user, card]] of cards.entries()) a.lock!.joined(user, `x${at}`, JSON.stringify(card));
		a.lock!.joined('user-3', 'x9', '{');
		await call.wait(2_000);
		expect(call.said.length).toBe(before);
		expect(a.lock!.view).toEqual({ state: 'waiting', who: 'user-4' });
		await call.wait(14_000);
		expect(a.lock!.view).toEqual({ state: 'missing', who: 'user-4' });
		expect(call.said.filter(({ words }) => words.keys).length).toBe(2);
	});

	test('cannot say of one connection that it is two people\'s, or send somebody away under another name', async () => {
		const { call, people: [a, b] } = await trip('user-1', 'user-2');
		a.lock!.joined('user-3', b.socket, null);
		a.lock!.left('user-3', [b.socket]);
		await call.wait(1_000);
		expect([a.lock!.view, a.diary.includes('sees user-3')]).toEqual([{ state: 'locked' }, false]);
		await all([a, b], 'hello');
		expect(heard(a, 'hello')).toEqual(['hello user-2']);
	});

	test('cannot hand over a key in somebody\'s name, and one device that is broken keeps nobody from theirs', async () => {
		const { call, people: [a, b] } = await trip('user-1', 'user-2'), c = call.person('user-3', await device('c'));
		call.speaks = (words, from, to) => (words.keys && to === c && from === a ? { ...words, keys: { ...words.keys, sig: btoa('x'.repeat(64)) } } : words);
		await c.enters();
		await call.wait(1_000);
		expect([c.lock!.view.who, c.state]).toEqual([undefined, 'locked']); // a moment longer
		await call.wait(1_000);
		expect(c.lock!.view).toEqual({ state: 'waiting', who: 'user-1' });
		call.speaks = (words) => words;
		await call.wait(3_000);
		expect(c.lock!.view).toEqual({ state: 'locked' });
		// Somebody whose app says something that is no key.
		const { identity: odd } = { identity: await device('odd') }, { makeHello } = await import('./callKeys');
		const hello = await makeHello(GROUP, 'user-4', odd, toBase64(Uint8Array.from({ length: 65 }, (_, at) => (at ? 17 : 4))));
		a.lock!.joined('user-4', 'odd', JSON.stringify({ hello }));
		const d = call.person('user-5', await device('d'));
		a.lock!.left('user-9', ['nobody']);
		b.leaves(); // now there is a new key, for everybody at once
		await d.enters();
		await call.wait(1_000);
		await all([a, c, d], 'hello');
		expect([a, c, d].map((one) => heard(one, 'hello').length)).toEqual([2, 2, 2]);
		expect([a, c].map((one) => generationOf(kidOf(call, one)))).toEqual([1, 1]); // and b has neither of these
	});
});

describe('a key that does not come, or is another one than before', () => {
	test('the call says whose, goes on trying, and the others hear each other', async () => {
		const { call, people: [a, b] } = await trip('user-1', 'user-2'), c = call.person('user-3', await device('c'));
		call.speaks = (words, from) => (from === c ? null : words);
		await c.enters();
		await call.wait(16_000);
		expect([a.lock!.view, b.lock!.view, c.lock!.view]).toEqual([{ state: 'missing', who: 'user-3' }, { state: 'missing', who: 'user-3' }, { state: 'locked' }]);
		const asked = () => call.said.filter((one) => one.from === a && one.words.ask).length;
		expect(asked()).toBe(4); // every three seconds, and after some time every five
		await call.wait(10_000);
		expect(asked()).toBe(6);
		await all([a, b], 'hello');
		expect([heard(a, 'hello').length, heard(c, 'hello').length]).toEqual([1, 2]);
		a.lock!.tryAgain();
		expect([a.state, asked()]).toEqual(['locked', 6]); // a moment without a word
		await settled();
		expect(asked()).toBe(7);
		call.speaks = (words) => words;
		await call.wait(6_000);
		expect(states(a, b, c)).toEqual(['locked', 'locked', 'locked']);
	});

	test('a new key that got lost: whoever cannot read any more asks for it', async () => {
		const { call, people } = await trip('user-1', 'user-2', 'user-3'), [a, b, c] = people;
		call.speaks = (words, from, to) => (from === a && to === b ? null : words);
		c.leaves();
		await settled();
		call.speaks = (words) => words;
		for (let at = 0; at < 8; at++) { a.says(`word ${at}`); await call.wait(500); }
		expect(heard(b, 'word').length).toBeGreaterThan(2);
		expect(heard(b, 'word').at(-1)).toBe('word 7');
		expect(call.said.filter(({ words }) => words.ask).length).toBe(1);
	});

	test('a question is answered, and the same one not again and again', async () => {
		const { call, people: [a, b] } = await trip('user-1', 'user-2'), { hello } = JSON.parse(b.card as string);
		await call.wait(1_000);
		for (const answers of [2, 3]) {
			for (let at = 0; at < 5; at++) { a.lock!.heard('2', b.socket, { hello, ask: 1 }); await settled(); }
			expect(keysTo(call, b, a).length).toBe(answers);
			await call.wait(1_000);
		}
	});

	test('a device that the server has kept quiet about gets the key as soon as it says who it is', async () => {
		const { call, people: [a] } = await trip('user-1'), b = call.person('user-2', await device('b'));
		await b.enters({ told: () => [] }); // so b does not know that a is there
		await settled();
		// But a has given b its key, so a is there. Who it is, b has to ask.
		expect([b.diary, keysTo(call, a, b)]).toEqual([['sees user-1'], []]);
		call.now += 3_000;
		b.lock!.tick();
		await settled();
		expect([keysTo(call, a, b).length, b.state, a.state]).toEqual([1, 'locked', 'locked']);
	});

	test('a key that nobody could be given is not made once more: no number of it comes twice', async () => {
		const { call, people: [a] } = await trip('user-1'), b = call.person('user-2', await device('b'));
		for (const [seq, text] of ['head', 'tags'].entries()) a.send({ seq, payload: spoken(text) });
		await settled();
		// The line is gone, and nobody has noticed yet.
		a.online = false;
		await b.enters();
		await call.wait(1_000);
		expect(keysTo(call, b, a)).toEqual([]);
		a.online = true;
		await call.wait(4_000);
		a.says('hello');
		await settled();
		expect([b.words, usedTwice]).toEqual([['head', 'tags', 'hello'], []]);
	});

	test('what was on its way when the key changed is still heard', async () => {
		const { call, people: [a, b, c] } = await trip('user-1', 'user-2', 'user-3');
		call.passes = (_, __, to) => (to === a ? null : _);
		b.says('said before');
		await settled();
		const [late] = from(call, b).slice(-1);
		c.leaves();
		await call.wait(2_000);
		a.hears(late);
		await settled();
		expect([generationOf((a.lock as any).members.get(b.socket).device.newest * 16), a.words]).toEqual([1, ['said before']]);
	});

	test('a device that was known with other keys is left out, and the call goes on without it', async () => {
		const mine = await device('mine'), sam = await device('sams');
		mine.known.set('user-2 sams', (await device('sams')).device);
		const call = group(), a = call.person('user-1', mine), b = call.person('user-2', sam), c = call.person('user-3', await device('c'));
		for (const one of [a, b, c]) { await one.enters(); await settled(); }
		await call.wait(1_000);
		expect([a.lock!.view, b.lock!.view]).toEqual([{ state: 'left-out', who: 'user-2' }, { state: 'locked' }]);
		await all([a, b, c], 'hello');
		expect([a.words, b.words, c.words.length]).toEqual([['hello user-3'], ['hello user-3'], 2]);
		a.lock!.accept();
		await call.wait(6_000);
		expect([keysTo(call, b, a), call.said.filter(({ from, words }) => from === a && words.ask)]).toEqual([[], []]);
		expect(mine.known.get('user-3 c')).toBeDefined();
	});

	test('where the person wants to be asked, a new device waits until they say yes', async () => {
		const call = group(), mine = await device('mine', { takesNew: false }), a = call.person('user-1', mine), b = call.person('user-2', await device('b')), c = call.person('user-3', await device('c'));
		mine.known.set('user-3 c', (c.identity as CallIdentity).device);
		for (const one of [a, b, c]) { await one.enters(); await settled(); }
		await all([a, b, c], 'first');
		expect([a.lock!.view, a.words, b.words]).toEqual([{ state: 'new-device', who: 'user-2' }, ['first user-3'], ['first user-3']]);
		a.lock!.accept();
		await settled();
		await all([a, b, c], 'then');
		expect([a.lock!.view, heard(a, 'then').length, heard(b, 'then').length]).toEqual([{ state: 'locked' }, 2, 2]);
		expect(heard(b, 'first')).toEqual(['first user-3']);
		expect([...mine.known.keys()].sort()).toEqual(['user-2 b', 'user-3 c']);
	});

	test('a new key for everybody is not for a device that still waits for a yes', async () => {
		const call = group(), mine = await device('mine', { takesNew: false }), a = call.person('user-1', mine), b = call.person('user-2', await device('b')), c = call.person('user-3', await device('c'));
		mine.known.set('user-3 c', (c.identity as CallIdentity).device);
		for (const one of [a, b, c]) { await one.enters(); await settled(); }
		c.leaves();
		await settled();
		await all([a], 'hello');
		expect([generationOf(kidOf(call, a)), a.lock!.view, keysTo(call, b, a), b.words]).toEqual([1, { state: 'new-device', who: 'user-2' }, [], []]);
	});

	test('a yes is for the one that the sign names, and never for a device with other keys than before', async () => {
		const call = group(), mine = await device('mine', { takesNew: false }), a = call.person('user-1', mine);
		mine.known.set('user-2 old', (await device('old')).device);
		const old = call.person('user-2', await device('old')), b = call.person('user-2', await device('new')), c = call.person('user-3', await device('c'));
		for (const one of [a, old, b, c]) { await one.enters(); await settled(); }
		const signs: LockView[] = [a.lock!.view];
		for (let yes = 0; yes < 3; yes++) { a.lock!.accept(); await settled(); signs.push(a.lock!.view); }
		// What can be answered is asked first, and then it says who stays outside.
		expect(signs).toEqual([{ state: 'new-device', who: 'user-2' }, { state: 'new-device', who: 'user-3' }, { state: 'left-out', who: 'user-2' }, { state: 'left-out', who: 'user-2' }]);
		await all([a, old, b, c], 'hello');
		expect([old, b, c].map((one) => heard(one, 'hello user-1').length)).toEqual([0, 1, 1]);
	});
});

describe('a connection of its own between two of them', () => {
	const offer = { type: 'offer', sdp: 'v=0\r\na=fingerprint:sha-256 AA' };
	const wire = <One>(one: One): One => JSON.parse(JSON.stringify(one));

	test('is signed for the one it goes to, and for nobody else', async () => {
		const { people: [a, b, c] } = await trip('user-1', 'user-2', 'user-3');
		const signed = wire(await a.lock!.signed('call-offer', offer, 'user-2'));
		expect(signed).toMatchObject(offer);
		expect(await b.lock!.takes('call-offer', signed, 'user-1')).toBe(true);
		for (const [who, what, description, user] of [
			[c, 'call-offer', signed, 'user-1'], [b, 'call-answer-sdp', signed, 'user-1'], [b, 'call-offer', signed, 'user-3'],
			[b, 'call-offer', { ...signed, sdp: 'v=0\r\na=fingerprint:sha-256 BB' }, 'user-1'], [b, 'call-offer', offer, 'user-1'],
			[b, 'call-offer', { ...offer, lock: { none: 1 } }, 'user-1'], [b, 'call-offer', { ...signed, lock: { ...(signed as any).lock, sig: undefined } }, 'user-1']
		] as [Person, string, object, string][]) expect(await who.lock!.takes(what, description, user)).toBe(false);
		// Word for word.
		const { end, identity } = await (a.lock as any).start as { end: any; identity: CallIdentity };
		expect(await identity.verify(end.hello.sign, descriptionText(GROUP, end, 'call-offer to user-2', offer, false), (signed as any).lock.sig)).toBe(true);
	});

	test('each device of somebody signs for its own', async () => {
		const { people: [a, b, c] } = await trip('user-1', 'user-2', 'user-2');
		for (const one of [b, c]) expect(await a.lock!.takes('call-offer', wire(await one.lock!.signed('call-offer', offer, 'user-1')), 'user-2')).toBe(true);
	});

	test('with who has left there is none, nor with a device that does not count', async () => {
		const mine = await device('mine', { takesNew: false }), call = group(), a = call.person('user-1', mine), b = call.person('user-2', await device('b'));
		for (const one of [a, b]) { await one.enters(); await settled(); }
		const signed = wire(await b.lock!.signed('call-offer', offer, 'user-1'));
		expect(await a.lock!.takes('call-offer', signed, 'user-2')).toBe(false);
		a.lock!.accept();
		expect(await a.lock!.takes('call-offer', signed, 'user-2')).toBe(true);
		// Also when that happens while the signature is being looked at.
		const { verify } = mine, meanwhile = async (happens: () => void): Promise<boolean> => {
			mine.verify = async (...all) => { happens(); return verify(...all); };
			const may = await a.lock!.takes('call-offer', signed, 'user-2');
			mine.verify = verify;
			return may;
		};
		expect([await meanwhile(() => {}), await meanwhile(() => b.leaves()), await a.lock!.takes('call-offer', signed, 'user-2')]).toEqual([true, false, false]);
		await b.enters();
		await settled();
		expect([await meanwhile(() => {}), await meanwhile(() => a.lock!.end()), await a.lock!.takes('call-offer', signed, 'user-2')]).toEqual([true, false, false]);
	});

	test('waits until it is clear who is in the call', async () => {
		const { call, people: [a] } = await trip('user-1'), b = call.person('user-2', await device('b'));
		const signed = a.lock!.signed('call-offer', offer, 'user-2');
		b.lock!.arrives({ say: () => true });
		let may: boolean | undefined;
		const asked = b.lock!.takes('call-offer', wire(await signed), 'user-1').then((yes) => { may = yes; });
		await settled();
		expect(may).toBeUndefined();
		await b.lock!.with([['user-1', a.socket, a.card]]);
		await asked;
		expect(may).toBe(true);
	});

	test('in an open call it does without a signature, but only from somebody who cannot sign, and ends when the call is locked', async () => {
		const call = group(), tom = call.person('user-9', 'older'), a = call.person('user-1', await device('a'), { lockedBefore: true }), b = call.person('user-2', await device('b'));
		for (const one of [tom, a, b]) { await one.enters(); await settled(); }
		let may: boolean | undefined;
		const asked = a.lock!.takes('call-offer', offer, 'user-9').then((yes) => { may = yes; });
		await settled();
		expect(may).toBeUndefined(); // the person is being asked
		a.lock!.talkAnyway();
		await asked;
		expect([may, await a.lock!.takes('call-offer', offer, 'user-2'), await b.lock!.takes('call-offer', offer, 'user-1')]).toEqual([true, false, false]);
		expect(await a.lock!.takes('call-offer', wire(await b.lock!.signed('call-offer', offer, 'user-1')), 'user-2')).toBe(true);
		tom.leaves();
		await call.wait(40_000);
		expect(a.cut).toEqual([]);
		await call.wait(6_000);
		expect([a.state, a.cut, b.cut]).toEqual(['locked', ['user-9'], []]);
	});

	test('where this device has no key, or the server is older, nobody can be checked', async () => {
		const call = group(), a = call.person('user-1', null), b = call.person('user-2', await device('b'));
		await a.enters();
		await b.enters({ told: () => undefined });
		expect(await a.lock!.signed('call-offer', offer, 'user-2')).toEqual({ ...offer, lock: { none: 1 } } as any);
		expect([await a.lock!.takes('call-offer', wire(await b.lock!.signed('call-offer', offer, 'user-1')), 'user-2'), await b.lock!.takes('call-offer', offer, 'user-1')]).toEqual([true, true]);
	});

	test('that they record stands in it too', async () => {
		const { people: [a, b] } = await trip('user-1', 'user-2');
		(a.lock as any).records = true; // no word of it has come through the server
		const signed: any = wire(await a.lock!.signed('call-offer', offer, 'user-2'));
		expect(await b.lock!.takes('call-offer', { ...signed, lock: { ...signed.lock, records: undefined } }, 'user-1')).toBe(false);
		expect(b.records).toEqual([]);
		expect(await b.lock!.takes('call-offer', signed, 'user-1')).toBe(true);
		expect(b.records).toEqual([['user-1', true]]);
	});
});

test('what is said about keys is only as big as it has to be', async () => {
	const { call, people: [a, b, c] } = await trip('user-1', 'user-2', 'user-3');
	expect((a.card as string).length).toBeLessThan(620);
	const entry = (words: unknown) => utf8(JSON.stringify(words)).length;
	for (const { words } of call.said) expect(entry(words)).toBeLessThan(420);
	for (const [seq, size] of [47, 60].entries()) a.send({ seq, payload: toBase64(new Uint8Array(size)) });
	const d = call.person('user-4', await device('d'));
	await d.enters();
	await settled();
	expect(entry(keysTo(call, d, a)[0].words)).toBeLessThan(900);
	expect([b.state, c.state]).toEqual(['locked', 'locked']);
});
