import { describe, expect, test } from 'bun:test';
import { playRound, readyToRun, startRun } from './engine';
import { FLOW_EXAMPLES } from './examples';
import { countAt, frameAt, recordRun } from './tape';
import { readFlowText, writeFlowText } from './text';
import { FLOW_LIMITS, emptyDoc } from './types';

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
	test('what is quicker than a round, with what makes it so', () => {
		const clock = 'round: 10 min\nFans -> Coins\n';
		expect(readFlowText(`${clock}source Fans: 1 every 5 min`).mistakes).toEqual([{ line: 3, why: 'short', what: '5 min' }]);
		expect(wrong(`${clock}step Coins: takes 2-20 min`)).toEqual(['3 short']);
		expect(wrong(`${clock}row Song: every 1 min`)).toEqual(['3 short']);
		expect(readFlowText(`${clock}player Quick: 12:30 Lunch = look 1, cook 10`).mistakes).toEqual([{ line: 3, why: 'short', what: 'look 1' }]);
		// It is still there for a round.
		expect(readFlowText(`${clock}player Quick: 12:30 Lunch = look 1`).doc.players[0].visits[0].does[0].rounds).toBe(1);
		expect(wrong(`${clock}source Fans: 1 every 10 min\nplayer Quick: 12:30 Lunch = look 10`)).toEqual([]);
	});
	test('hours beside minutes on a map without a clock', () => {
		expect(readFlowText('length: 120 rounds\nsource Bus: 1 every 2 h\nsource Bike: 1 every 30 min\nBus -> Stop\nBike -> Rack').mistakes).toEqual([{ line: 3, why: 'clock', what: '30 min' }]);
		expect(wrong('length: 3 days\nsource Bus: 1 every 2 h\nBus -> Stop')).toEqual(['2 clock']);
		expect(wrong('source Bus: 1 every 2 h\nBus -> Stop\nnumber buses: Stop per day')).toEqual(['3 clock']);
		// One kind of time is as good as a round, and a day of its own is not a time.
		expect(wrong('length: 7 days\nsource Bus: 1 every 2 days\nBus -> Stop')).toEqual([]);
		expect(wrong('cycle: day, 24 rounds\nlength: 3 days\nsource Bus: 1 every 2 h\nBus -> Stop')).toEqual([]);
		// The line that is there but makes no sense is named already.
		expect(wrong('round: soon\nsource Bus: 1 every 2 h\nsource Bike: 1 every 30 min\nBus -> Stop\nBike -> Rack')).toEqual(['1 time']);
	});
	test('half a thing, also from a dial', () => {
		expect(readFlowText('source Drip: 0.5 l\nDrip -> Pot').mistakes).toEqual([{ line: 1, why: 'whole', what: '0.5' }]);
		expect(wrong('store Purse: start 100\nPurse -> Hat: 2.5 coins, first 1.5, then +0.5')).toEqual(['2 whole', '2 whole', '2 whole']);
		expect(wrong('Tap -> Pot\nstore Pot: start 1.5, limit 9.5')).toEqual(['2 whole', '2 whole']);
		const { doc, mistakes } = readFlowText('Tap -> Pot\ndial Rate: 0.5 l, 0-2\nsource Tap: {Rate}');
		expect(mistakes).toEqual([{ line: 2, why: 'whole', what: 'Rate' }]);
		expect(doc.dials[0]).toEqual({ name: 'Rate', value: 1, min: 0, max: 2, step: 1, unit: 'l' });
		// A share is fine with it, and so is what a rule looks at.
		expect(wrong('dial Luck: 12.5, 0-50\nRain -> Lands?\nLands? -> Field: {Luck}%\nLands? -> River: 2.5%\nrule R: when Field over 1.5, slow Rain to 12.5%')).toEqual([]);
	});
	test('two parts on one spot', () => {
		expect(readFlowText('A -> B -> D\nA -> C -> D\nsource A: at 1 1\nstore B: at 2 2\nstore C: at 2 2\ngoal D: at 1 3').mistakes).toEqual([{ line: 5, why: 'same', what: 'C' }]);
		expect(wrong('A -> B\nsource A: at 1 1\ngoal B: at 1.5 1')).toEqual([]);
		expect(wrong('loop One:\n- Look (at 1 1) -> Buy (at 1 1)')).toEqual(['2 same']);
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
		for (const bit of ['a ', '-', '"', '(', '1 in ', 'gets ', ', ', ' - ', ' ', '1', '\t', 'a;', 'a or ', '{']) {
			const from = performance.now();
			for (const line of [`loop x:\n- a${bit.repeat(11_900)}"x`, `source X: 1${bit.repeat(11_900)}!`, `rule X: when${bit.repeat(11_900)}x`, `${bit.repeat(11_900)}-> b`, `player X: ${bit.repeat(4000)}= x 1`]) readFlowText(line.slice(0, 11_950));
			readFlowText(`rule X: when ${bit.repeat(4000)}`.slice(0, 11_900));
			readFlowText(`row X: ${bit.repeat(4000)}`.slice(0, 11_900));
			readFlowText(`number X: ${bit.repeat(4000)}`.slice(0, 11_900));
			readFlowText(`source X: ${bit.repeat(4000)}`.slice(0, 11_900));
			expect({ bit, slow: performance.now() - from > 1500 }).toEqual({ bit, slow: false });
		}
	});
});

describe('too much of everything', () => {
	const lines = (n: number, line: (i: number) => string) => Array.from({ length: n }, (_, i) => line(i)).join('\n').slice(0, 12_000);
	test('is cut off, named once and quick', () => {
		const texts = {
			chain: 'a->b->'.repeat(1900) + 'a',
			links: lines(4000, () => 'a->b'),
			parts: lines(4000, (i) => `store s${i}`),
			steps: `loop x:\n${lines(2000, (i) => `- a${i} ..> a${i + 1}`)}`,
			between: `loop x:\n${lines(2000, (i) => `- a${i % 9} ..> b${i % 7}`)}`,
			rows: `a -> b\n${lines(2000, (i) => `row r${i}: b`)}`,
			dials: `a -> b\n${lines(2000, (i) => `dial d${i}: 1`)}`,
			doings: `a -> b\n${lines(2000, (i) => `doing d${i}: x`)}`,
			players: `a -> b\n${lines(2000, (i) => `player p${i}: 1 = x 1`)}`,
			visits: `a -> b\nplayer p: ${lines(2000, (i) => `${i} = x 1;`).replaceAll('\n', ' ')}`,
			rules: `a -> b\n${lines(30, (i) => `rule r${i}: when b over ${i}, stop ${lines(28, (k) => `s${k}`).replaceAll('\n', ', ')}`)}\n${lines(28, (i) => `store s${i}`)}`
		};
		for (const [what, text] of Object.entries(texts)) {
			const from = performance.now();
			const { doc, mistakes } = readFlowText(text.slice(0, 12_000));
			expect({ what, slow: performance.now() - from > 400 }).toEqual({ what, slow: false });
			expect({ what, many: mistakes.filter(({ why }) => why === 'many').length }).toEqual({ what, many: 1 });
			expect(doc.parts.length).toBeLessThanOrEqual(FLOW_LIMITS.parts);
			expect(doc.links.length + doc.parts.reduce((sum, part) => sum + (part.rule?.on.length ?? 0), 0)).toBeLessThanOrEqual(FLOW_LIMITS.links);
			expect(doc.loop?.steps.length ?? 0).toBeLessThanOrEqual(FLOW_LIMITS.steps);
			for (const list of [doc.rows, doc.dials, doc.doings, doc.players, ...doc.players.map((player) => player.visits)]) expect(list.length).toBeLessThanOrEqual(FLOW_LIMITS.lines);
		}
	});
	test('a cycle longer than any run is a mistake, not a page that dies', () => {
		for (const text of ['cycle: x, 100000000 rounds\nA -> B', 'round: 1 s\ncycle: year, 365 days\nA -> B', 'cycle: x, 1000000000000 rounds\nA -> B']) {
			const { doc, mistakes } = readFlowText(text);
			expect(mistakes.map(({ why }) => why)).toEqual(['time']);
			expect(doc.cycle.rounds).toBeLessThanOrEqual(FLOW_LIMITS.rounds);
			expect(recordRun(doc).rounds).toBeGreaterThan(0);
		}
	});
});

describe('what people type anyway', () => {
	const read = (text: string) => readFlowText(text);
	const part = (text: string, name: string) => read(text).doc.parts.find((one) => one.name === name)!;
	test('the same name twice is there once, or named as a mistake', () => {
		expect(part('A -> B\nrule R: when B over 5, stop A, a, A', 'R').rule!.on).toEqual(['A']);
		const { chart } = read('A -> B\nchart: B, b, marks B, B').doc;
		expect([chart!.parts, chart!.marks]).toEqual([['B'], ['B']]);
		expect(read('A -> B\nplayer X: 1 = look 1\nplayer x: 2 = look 1').mistakes).toEqual([{ line: 3, why: 'twice', what: 'x' }]);
		// The same shop open twice a day is two rows, and nothing is wrong with that.
		expect(read('round: 1 h\nA -> B\nrow Shop: 9:00-12:00 open\nrow Shop: 13:00-18:00 open').doc.rows.length).toBe(2);
	});
	test('a dial is found whatever its capitals', () => {
		const { doc, mistakes } = read('dial Price: 20 coins, 5-50\nstore Purse: start 100\nPurse -> Hat: {price} coins');
		expect(mistakes).toEqual([]);
		expect(readyToRun(doc).amount[0]).toBe(20);
		expect(readyToRun(doc, { dials: { Price: 30 } }).amount[0]).toBe(30);
	});
	test('a long name is one part, wherever it stands', () => {
		const long = 'x'.repeat(90);
		const { doc } = read(`source ${long}: 2\n${long} -> Barn`);
		expect(doc.parts.map(({ kind, gives }) => [kind, gives])).toEqual([['source', 2], ['goal', undefined]]);
	});
	test('from midnight to midnight is always', () => {
		expect(part('round: 1 h\nsource Shop: 1 every 1 h, between 0:00 and 24:00\nShop -> Sold', 'Shop').hours).toBeUndefined();
		expect(part('round: 1 h\nsource Shop: 1 every 1 h, between 9:00 and 17:00\nShop -> Sold', 'Shop').hours).toEqual([9, 17]);
		expect(part('round: 1 h\nsource Shop: 1 every 1 h, between 9:00 and 9:20\nShop -> Sold', 'Shop').hours).toEqual([9, 10]);
	});
	test('places count from 1, and all parts have one or none', () => {
		expect(part('A -> B\nstore A: at 0 0\ngoal B: at 2 2', 'A').at).toEqual([1, 1]);
		expect(read('A -> B\nstore A: at 1 1').mistakes).toEqual([{ line: 2, why: 'place', what: 'B' }]);
	});
	test('a share at the end of a chain is about the chance in it', () => {
		const kinds = (text: string) => {
			const { doc, mistakes } = read(text);
			expect(mistakes).toEqual([]);
			return [doc.parts.map(({ kind }) => kind).join(' '), doc.links.map(({ share }) => share ?? '-').join(' ')];
		};
		expect(kinds('Rain -> Lands? -> Field: 80%')).toEqual(['source chance goal', '- 80']);
		expect(kinds('Rain -> Lands -> Field: 80%\nchance Lands')).toEqual(['source chance goal', '- 80']);
		expect(kinds('Rain -> Lands -> Field: 80%')).toEqual(['source chance goal', '- 80']);
		expect(kinds('Rain -> Lands? -> Field -> Barn: 80%')).toEqual(['source chance store goal', '- 80 -']);
		expect(countAt(recordRun(read('length: 100 rounds\nRain -> Lands? -> Field: 80%').doc), 60, 2)).toBeGreaterThan(30);
		expect(read('Rain -> Lands? -> Field: 80%\nLands? -> River: 40%').mistakes).toEqual([{ line: 2, why: 'share', what: 'Lands?' }]);
	});
	test('a number goes by the player it names, whatever the capitals and quotes', () => {
		const text = (as: string) => `round: 1 h\nplayer Lazy: 12:00 Lunch = cook 60\nplayer "All day": 8:00 Work = cook 600\nsource Fans: 1 every 1 h, while cook\nFans -> Coins\nnumber a: Coins per day, as ${as}`;
		for (const as of ['All day', 'all day', '"All day"']) {
			const { doc, mistakes } = read(text(as));
			expect({ as, mistakes }).toEqual({ as, mistakes: [] });
			expect(doc.numbers[0].as).toBe('All day');
		}
		expect(read(text('All')).mistakes).toEqual([{ line: 6, why: 'player', what: 'All' }]);
		expect(read(text('All')).doc.numbers[0].as).toBeUndefined();
	});
	test('a visit at round 150 is at round 150', () => {
		expect(read('cycle: fight, 200 rounds\nlength: 1 fight\nplayer Me: 150 Late = look 10\nFans -> Coins').doc.players[0].visits).toEqual([{ at: 150, name: 'Late', does: [{ doing: 'look', rounds: 10 }] }]);
	});
	test('a dotted line takes all its words', () => {
		const words = (rest: string) => {
			const { doc, mistakes } = read(`A -> B\nB ..> A: ${rest}`);
			expect(mistakes).toEqual([]);
			expect(readFlowText(writeFlowText(doc)).doc).toEqual(doc);
			return doc.links[1].label;
		};
		expect(words('new recipes, but not more coins')).toBe('new recipes, but not more coins');
		expect(words('3 times faster')).toBe('3 times faster');
		expect(words('50% faster')).toBe('50% faster');
		expect(words('"a, b"')).toBe('a, b');
		expect(words('more "coins", less work')).toBe('more coins, less work');
	});
	test('a thing that reads like a share comes back as the thing', () => {
		for (const thing of ['% water', 'of 3 kinds', 'in 5 minutes', '/ 2', '%', 'in total', 'olives'])
			for (const share of [undefined, 45]) {
				const doc = { ...emptyDoc(), parts: [{ id: 'A', kind: share ? ('chance' as const) : ('store' as const), name: 'A' }, { id: 'B', kind: 'goal' as const, name: 'B' }], links: [{ id: 'l', from: 'A', to: 'B', amount: share ? 1 : 20, thing, ...(share ? { share } : {}) }] };
				const { doc: back, mistakes } = readFlowText(writeFlowText(doc));
				expect(mistakes).toEqual([]);
				expect([back.links[0].amount, back.links[0].share, back.links[0].thing]).toEqual([share ? 1 : 20, share, thing]);
			}
	});
	test('a chance that gives away too much is told so', () => {
		expect(read('Rain -> Lands?\nLands? -> Field: 80%\nLands? -> River: 40%').mistakes).toEqual([{ line: 3, why: 'share', what: 'Lands?' }]);
		expect(read('Rain -> Lands?\nLands? -> Field: 1 in 3\nLands? -> River: 2 in 3').mistakes).toEqual([]);
	});
	test('a rule counts by the cycle of the map, not by anything else', () => {
		const rule = (unit: string) => read(`round: 1 h\ncycle: week, 7 days\nA -> B\nrule R: when B gets 18 a ${unit}, stop A`);
		expect(rule('week').mistakes).toEqual([]);
		expect(rule('day').mistakes).toEqual([{ line: 4, why: 'word', what: 'a day' }]);
	});
	test('a store can wait until somebody does something', () => {
		const { doc, mistakes } = read('cycle: day, 10 rounds\nlength: 1 day\ndoing look: Looking\nplayer X: 6 = look 2\nsource Rain\nstore Jar: limit 4, while look\nRain -> Jar\nJar -> Coins: 9');
		expect(mistakes).toEqual([]);
		const tape = recordRun(doc);
		const at = (round: number, name: string) => countAt(tape, frameAt(tape, round), tape.net.index.get(name)!);
		expect([at(5, 'Jar'), at(5, 'Coins'), at(8, 'Coins')]).toEqual([4, 0, 5]);
		expect(readFlowText(writeFlowText(doc)).doc).toEqual(doc);
	});
	test('names come back from the text the way they went in', () => {
		for (const odd of ['#support', '// later', 'Raw → Clean', '5” pipe', 'a "b" c', 'x'.repeat(90)]) {
			const text = writeFlowText({ ...emptyDoc(), parts: [{ id: 'one', kind: 'store', name: odd, limit: 12 }, { id: 'two', kind: 'goal', name: 'Team' }], links: [{ id: 'l', from: 'one', to: 'two', amount: 2 }] });
			const { doc, mistakes } = readFlowText(text);
			expect({ odd, mistakes }).toEqual({ odd, mistakes: [] });
			expect(doc.parts[0].name).toBe(odd.replace(/["”]/g, "'").slice(0, 80));
			expect(doc.parts[0].limit).toBe(12);
			expect(doc.links.map(({ from, to, amount }) => [from, to, amount])).toEqual([[doc.parts[0].id, 'Team', 2]]);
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
	const more = `${source}\ncycle: day\ndoing cook: At the stove\nplayer Quick: 12:30 Lunch = look 10, cook 30\nsource Fans: 1 every 10 min, while cook\nFans -> Coins: 20 coins, first 5, then +10\nloop One visit:\n- Look -> Serve: who is here?`;
	expect(readFlowText(more).mistakes).toEqual([]);
	expect(readFlowText('length: 60 rounds\ncycle: fight, 20 rounds\nsource Rain: 2 every 3 rounds, at 2 3\nstore Barrel: at 2 4\nRain -> Barrel').mistakes).toEqual([]);
});
