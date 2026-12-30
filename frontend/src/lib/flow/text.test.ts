import { describe, expect, test } from 'bun:test';
import { playRound, readyToRun, startRun } from './engine';
import { FLOW_EXAMPLES } from './examples';
import { readFlowText, writeFlowText } from './text';

const part = (doc: ReturnType<typeof readFlowText>['doc'], id: string) => doc.parts.find((one) => one.id === id)!;

describe('the examples', () => {
	for (const { key, text } of FLOW_EXAMPLES) {
		test(`${key} reads without a mistake, and comes back the same after writing it`, () => {
			const { doc, mistakes } = readFlowText(text);
			expect(mistakes).toEqual([]);
			const again = readFlowText(writeFlowText(doc));
			expect(again.mistakes).toEqual([]);
			expect(again.doc).toEqual(doc);
			expect(writeFlowText(again.doc)).toBe(writeFlowText(doc));
		});
		test(`${key} fits into one message of an AI`, () => expect(text.length).toBeLessThan(key === 'stall' ? 5000 : 2000));
		test(`${key} moves things`, () => {
			const net = readyToRun(readFlowText(text).doc);
			const state = startRun(net);
			while (state.round < net.rounds) playRound(net, state);
			for (const goal of net.parts.filter((one) => one.kind === 'goal')) expect({ goal: goal.id, got: state.have[net.index.get(goal.id)!] > 0 }).toEqual({ goal: goal.id, got: true });
		});
	}
});

describe('reading', () => {
	test('three words are enough for a map', () => {
		const { doc, mistakes } = readFlowText('Tap -> Bucket -> Garden');
		expect(mistakes).toEqual([]);
		expect(doc.parts.map((one) => `${one.kind} ${one.name}`)).toEqual(['source Tap', 'store Bucket', 'goal Garden']);
	});
	test('guesses chance and choice', () => {
		const { doc } = readFlowText('Fish -> Bite?\nBite? -> Pearls: 2 in 5\nBite? -> Boots\nPearls -> What now?\nWhat now? -> Hat: 5\nWhat now? -> Boat: 50');
		expect([part(doc, 'Bite?').kind, part(doc, 'What now?').kind, part(doc, 'Boots').kind]).toEqual(['chance', 'choice', 'goal']);
		const net = readyToRun(doc);
		expect(net.share[net.linkIndex.get('Bite? -> Boots')!]).toBe(60);
	});
	test('names with odd signs go in quotes', () => {
		const { doc, mistakes } = readFlowText('source "Rain, wind: all of it": 2 every 3 rounds\n"Rain, wind: all of it" -> Lake');
		expect(mistakes).toEqual([]);
		expect(doc.links[0].from).toBe('Rain, wind: all of it');
		expect(readFlowText(writeFlowText(doc)).doc).toEqual(doc);
	});
	test('a part may say its name first', () => {
		const one = readFlowText('source Work: one every 1-3 h\nstore Coins: starts 5\nWork -> Coins');
		const other = readFlowText('Work: source, one every 1-3 h\nCoins: store, starts 5\nWork -> Coins');
		expect(other.mistakes).toEqual([]);
		expect(other.doc).toEqual(one.doc);
	});
	test('no word is known just because every object has it', () => {
		for (const word of ['constructor', 'toString', '__proto__']) {
			const { doc, mistakes } = readFlowText(`${word} X: 5\nX: ${word}\nlength: 3 ${word}\nsource Y: 1 every 2 ${word}\nY -> Z`);
			expect(mistakes.length).toBeGreaterThan(2);
			expect(doc.parts.map((part) => part.kind)).toEqual(['source', 'goal']);
		}
	});
	test('names are found whatever their capitals', () => {
		const { doc } = readFlowText('store Coins\ntap -> coins\nCOINS -> Hat');
		expect(doc.parts.map((one) => one.id)).toEqual(['Coins', 'tap', 'Hat']);
	});
	test('times of day start where the day starts', () => {
		const { doc } = readFlowText('round: 1 min\nday starts: 6:00\nsource Owls: between 22:00 and 2:00\nOwls -> Seen\nplayer Me: 7 am Breakfast = look 5');
		expect(part(doc, 'Owls').hours).toEqual([16 * 60, 20 * 60]);
		expect(doc.players[0].visits[0]).toEqual({ at: 60, name: 'Breakfast', does: [{ doing: 'look', rounds: 5 }] });
	});
	test('every way of writing a rule', () => {
		const rule = (line: string) => {
			const { doc, mistakes } = readFlowText(`cycle: day, 10 rounds\nTap -> Coins\nFair -> Seen\nrule Gate: ${line}`);
			return mistakes.length ? mistakes : part(doc, 'Gate').rule;
		};
		expect(rule('when Coins gets 20 a day, slow Tap, Fair to 1 in 5')).toEqual({ of: 'Coins', when: 'today', than: 20, then: 'slow', speed: 20, on: ['Tap', 'Fair'] });
		expect(rule('when Coins over 50, stop Tap, planned')).toEqual({ of: 'Coins', when: 'over', than: 50, then: 'stop', speed: 0, on: ['Tap'] });
		expect(rule('when Coins has more than 50, stop Tap')).toEqual({ of: 'Coins', when: 'over', than: 50, then: 'stop', speed: 0, on: ['Tap'] });
		expect(rule('when Coins has 50, open Fair, "a fair"')).toEqual({ of: 'Coins', when: 'has', than: 50, then: 'open', speed: 100, on: ['Fair'] });
		expect(rule('when Coins under 5, open Fair')).toEqual({ of: 'Coins', when: 'under', than: 5, then: 'open', speed: 100, on: ['Fair'] });
	});
});

describe('mistakes', () => {
	const wrong = (text: string) => readFlowText(text).mistakes.map(({ line, why }) => `${line} ${why}`);
	test('are named with their line, and the rest still plays', () => {
		const { doc, mistakes } = readFlowText('Tap -> Bucket\nwhat is this\nsource Tap: fast\nBucket -> Garden');
		expect(mistakes).toEqual([{ line: 2, why: 'line', what: 'what is this' }, { line: 3, why: 'word', what: 'fast' }]);
		expect(doc.links.length).toBe(2);
	});
	test('unknown names, dials and times', () => {
		expect(wrong('Tap -> Bucket: {Price}')).toEqual(['1 dial']);
		expect(wrong('Tap -> Bucket\nchart: Bukcet')).toEqual(['2 part']);
		expect(wrong('Tap -> Bucket\nround: soon')).toEqual(['2 time']);
		expect(wrong('Tap -> Bucket\nstart as: Nobody')).toEqual(['2 player']);
		expect(wrong('Tap -> Tap')).toEqual(['1 link', '1 empty']);
		expect(wrong('')).toEqual(['1 empty']);
		expect(wrong('store A\nstore A\nTap -> A')).toEqual(['2 twice']);
	});
	test('nothing typed makes it throw or take long', () => {
		const bits = ['->', '..>', ':', ',', ';', '"', '(', ')', '{', '}', '=', '-', '\n', '\n', ' ', 'source ', 'store ', 'rule ', 'when ', 'player ', 'loop x:\n', '- ', 'a', 'B?', '7:30', '4 in 10', '1/0', 'every ', '3 min', 'number ', 'chart ', 'row ', 'dial ', 'title:', 'round:', 'length:', '99999999999', '0', '-1', 'start ', 'limit ', '💧', 'ชา'];
		let n = 12345;
		const next = () => (n = (Math.imul(n, 1103515245) + 12345) & 0x7fffffff);
		const from = performance.now();
		for (let i = 0; i < 4000; i++) {
			let text = '';
			for (let k = 0; k < 5 + (next() % 60); k++) text += bits[(next() >> 8) % bits.length];
			const { doc } = readFlowText(text);
			const net = readyToRun(doc);
			const state = startRun(net);
			for (let k = 0; k < 5; k++) playRound(net, state);
			writeFlowText(doc);
		}
		expect(performance.now() - from).toBeLessThan(20_000);
	});
	test('a very long line of the same sign stays quick', () => {
		for (const bit of ['a ', '-', '"', '(', '1 in ', 'gets ', ', ', ' - ']) {
			const from = performance.now();
			readFlowText(`rule X: when ${bit.repeat(4000)}`.slice(0, 11_900));
			readFlowText(`row X: ${bit.repeat(4000)}`.slice(0, 11_900));
			readFlowText(`number X: ${bit.repeat(4000)}`.slice(0, 11_900));
			readFlowText(`source X: ${bit.repeat(4000)}`.slice(0, 11_900));
			expect({ bit, slow: performance.now() - from > 1500 }).toEqual({ bit, slow: false });
		}
	});
});

// What an AI is told to write has to work as it stands there.
test('the guide for AIs shows a map without a mistake, and every word in it is known', async () => {
	const guide = await Bun.file(new URL('../../../../core/crates/wabi-server/assets/ai_connect/flow-map-guide.txt', import.meta.url)).text();
	const source = guide.match(/```flow\n([\s\S]*?)\n```/)![1];
	const { doc, mistakes } = readFlowText(source);
	expect(mistakes).toEqual([]);
	expect(new Set(doc.parts.map((part) => part.kind))).toEqual(new Set(['source', 'chance', 'store', 'step', 'choice', 'goal', 'rule']));
	expect(doc.numbers).toHaveLength(2);
	const more = `${source}\ncycle: day\ndoing cook: At the stove\nplayer Quick: 12:30 Lunch = look 1, cook 5\nsource Fans: 1 every 5 min, while cook\nFans -> Coins: 20 coins, first 5, then +10\nloop One visit:\n- Look -> Serve: who is here?`;
	expect(readFlowText(more).mistakes).toEqual([]);
	expect(readFlowText('length: 60 rounds\ncycle: fight, 20 rounds\nsource Rain: 2 every 3 rounds, at 2 3\nRain -> Barrel').mistakes).toEqual([]);
});
