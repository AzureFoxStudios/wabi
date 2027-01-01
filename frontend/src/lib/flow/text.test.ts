import { describe, expect, test } from 'bun:test';
import { playRound, readyToRun, roundsIn, startRun } from './engine';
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
		expect(rule('when Coins gets 20 a day, slow Tap, Fair to 1 in 5')).toEqual({ of: 'Coins', when: 'has', today: true, than: 20, then: 'slow', speed: 20, on: ['Tap', 'Fair'] });
		expect(rule('when Coins gets less than 5 a day, open Fair')).toEqual({ of: 'Coins', when: 'under', today: true, than: 5, then: 'open', speed: 100, on: ['Fair'] });
		expect(rule('when Coins under 5 a day, open Fair')).toEqual(rule('when Coins gets under 5 a day, open Fair'));
		expect(rule('when Coins over 1,500, stop Tap')).toEqual({ of: 'Coins', when: 'over', than: 1500, then: 'stop', speed: 0, on: ['Tap'] });
		expect(rule('when Coins over 50, stop Tap, planned')).toEqual({ of: 'Coins', when: 'over', than: 50, then: 'stop', speed: 0, on: ['Tap'] });
		expect(rule('when Coins has more than 50, stop Tap')).toEqual({ of: 'Coins', when: 'over', than: 50, then: 'stop', speed: 0, on: ['Tap'] });
		for (const says of ['has 0', 'reaches 0', 'has 5 or less', 'has 5 left', 'has only 5', 'over 5 and Fair is open', 'gets 100', 'gets 100 in total']) expect({ says, is: rule(`when Coins ${says}, stop Tap`) }).toEqual({ says, is: [{ line: 4, why: 'word', what: expect.any(String) }] });
		expect(rule('when Coins has 50, open Fair, "a fair"')).toEqual({ of: 'Coins', when: 'has', than: 50, then: 'open', speed: 100, on: ['Fair'] });
		expect(rule('when Coins under 5, open Fair')).toEqual({ of: 'Coins', when: 'under', than: 5, then: 'open', speed: 100, on: ['Fair'] });
	});
});

describe('mistakes', () => {
	const wrong = (text: string) => readFlowText(text).mistakes.map(({ line, why }) => `${line} ${why}`);
	test('are named with their line, and the rest still plays', () => {
		const { doc, mistakes } = readFlowText('Tap -> Bucket\nwhat is this\nsource Tap: fast\nBucket -> Garden');
		expect(mistakes).toEqual([{ line: 2, why: 'line', what: 'what is this' }, { line: 3, why: 'name', what: 'fast' }]);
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
		expect(wrong('store Purse: start 100\nWhat? -> Hat: 2.5 coins, first 1.5, then +0.5\nPurse -> What?')).toEqual(['2 whole', '2 whole', '2 whole']);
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
			visits: `cycle: day, 9000 rounds\na -> b\nplayer p: ${lines(2000, (i) => `${i} = x 1;`).replaceAll('\n', ' ')}`,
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
	const part = (from: string | ReturnType<typeof readFlowText>['doc'], name: string) => (typeof from === 'string' ? read(from).doc : from).parts.find((one) => one.name === name)!;
	test('the same name twice is there once, or named as a mistake', () => {
		expect(part('A -> B\nrule R: when B over 5, stop A, a, A', 'R').rule!.on).toEqual(['A']);
		const { chart } = read('A -> B\nchart: B, b, marks B, B').doc;
		expect([chart!.parts, chart!.marks]).toEqual([['B'], ['B']]);
		expect(read('cycle: day, 9 rounds\nA -> B\nplayer X: 1 = look 1\nplayer x: 2 = look 1').mistakes).toEqual([{ line: 4, why: 'twice', what: 'x' }]);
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
				const doc = { ...emptyDoc(), parts: [{ id: 'A', kind: share ? ('chance' as const) : ('store' as const), name: 'A' }, { id: 'B', kind: 'goal' as const, name: 'B' }, { id: 'C', kind: 'source' as const, name: 'C' }], links: [{ id: 'l', from: 'A', to: 'B', amount: share ? 1 : 20, thing, ...(share ? { share } : {}) }, { id: 'm', from: 'C', to: 'A', amount: 1 }] };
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
		expect(rule('day').mistakes).toEqual([{ line: 4, why: 'word', what: '18 a day' }]);
	});
	describe('times', () => {
		const every = (line: string, head = 'round: 1 day\nlength: 360 days') => {
			const { doc, mistakes } = read(`${head}\nPay -> Purse\nsource Pay: ${line}`);
			return mistakes.length ? mistakes.map(({ line, why, what }) => `${line} ${why} ${what}`) : [part(doc, 'Pay').gives ?? 1, part(doc, 'Pay').every && roundsIn(doc, part(doc, 'Pay').every!.from, part(doc, 'Pay').every!.unit)];
		};
		test('weeks, months, and however people say it', () => {
			for (const line of ['900 every month', '900 a month', '900 euros per month', '900 once a month', '900 every 30 days', '900 every 1 month']) expect({ line, is: every(line) }).toEqual({ line, is: [900, 30] });
			expect([every('once a week'), every('twice a day'), every('every other day'), every('5 every 2 weeks'), every('one a day')]).toEqual([[1, 7], [2, 1], [1, 2], [5, 14], [1, 1]]);
		});
		test('one it does not know is named, and never becomes every round', () => {
			expect(every('900 every payday')).toEqual(['4 time 900 every payday']);
			for (const line of ['5 / visit', '1 a day at noon', '5 each visit', '900 bi-weekly', '100 monthly for a year', '10 daily except Sundays', '5 or less a day']) expect({ line, is: every(line)[0] }).toEqual({ line, is: expect.stringMatching(/time|word|name/) });
			for (const line of ['10 once', '900 on Friday', '5 coins, 3 gems', 'coins every day', '1-3 a day', '5 20 a day']) expect({ line, is: every(line)[0] }).toEqual({ line, is: expect.stringMatching(/word|name/) });
			// What could be read of it counts all the same.
			expect(part('source Pay: 900 on Friday\nPay -> Purse', 'Pay').gives).toBe(900);
			expect(every('3 coins')).toEqual([3, undefined]);
		});
		test('what the map goes round in is a time too', () => {
			expect(every('1 every fight', 'cycle: fight, 20 rounds')).toEqual([1, 20]);
			expect(every('1 every 2 fights', 'cycle: fight, 20 rounds')).toEqual([1, 40]);
			expect(every('900 every month', 'round: 1 day\ncycle: month, 31 days')).toEqual([900, 31]);
			expect(every('1 every ไฟต์', 'cycle: ไฟต์, 12 rounds')).toEqual([1, 12]);
			expect(every('1 a boss fight', 'cycle: boss fight, 9 rounds')).toEqual([1, 9]);
		});
		test('a map that says how long a day is knows how long two are, and an hour', () => {
			expect(every('1 every 2 days', 'cycle: day, 24 rounds')).toEqual([1, 48]);
			expect(every('1 every 2 h', 'cycle: day, 24 rounds')).toEqual([1, 2]);
			expect(every('1 every 30 min', 'cycle: day, 24 rounds')).toEqual(['3 short 30 min']);
			expect(every('1 a day', 'cycle: week, 7 rounds')).toEqual([1, 1]);
		});
		test('a map may count in weeks', () => {
			const { doc, mistakes } = read('round: 7 days\nlength: 52 rounds\nsource Salary: 500 every 7 days\nSalary -> Purse\nnumber saved: Purse per week');
			expect(mistakes).toEqual([]);
			expect([doc.round, doc.length, doc.cycle]).toEqual([604_800, 52, { name: 'round', rounds: 1 }]);
			expect(readFlowText(writeFlowText(doc)).doc).toEqual(doc);
			expect(read('round: 1 week\nlength: 52 weeks\nA -> B').doc.length).toBe(52);
			// But then it has no nine to five.
			expect(read('round: 1 week\nA -> B\nsource A: between 9:00 and 17:00').mistakes).toEqual([{ line: 3, why: 'short', what: '9:00 and 17:00' }]);
			expect(read('round: 1 day\nA -> B\nplayer X: 12:30 Lunch = look 5').mistakes.map(({ why }) => why)).toEqual(['short']);
		});
		test('a run that is longer than any may be is named', () => {
			expect(read('round: 5 s\nlength: 30 days\nA -> B').mistakes).toEqual([{ line: 2, why: 'many', what: '' }]);
			expect(read('round: 1 min\nlength: 1 month\nA -> B').mistakes).toEqual([]);
		});
	});
	describe('numbers', () => {
		const link = (line: string) => {
			const { doc, mistakes } = read(`store Coins\nCoins -> Hat: ${line}`);
			const { amount, thing, share } = doc.links[0];
			return mistakes.length ? mistakes.map(({ why, what }) => `${why} ${what}`) : [amount, thing, share];
		};
		test('a thousand is a thousand', () => {
			expect([link('1,500 coins'), link('1 500 coins'), link('12,500,000 coins'), link('1,000')]).toEqual([[1500, 'coins', undefined], [1500, 'coins', undefined], [12_500_000, 'coins', undefined], [1000, undefined, undefined]]);
			const { doc, mistakes } = read('dial Price: 1,500 coins, 500-5,000\nstore Coins: start 12 000, limit 1,000,000\nsource Pay: 2,500 every 3 rounds\nPay -> Coins -> Stall\nnumber a stall: rounds to 1,500 Coins\ntitle: 1,000 ways\nStall ..> Pay: "1,000 more"');
			expect(mistakes).toEqual([]);
			expect(doc.dials[0]).toMatchObject({ value: 1500, min: 500, max: 5000 });
			expect([part(doc, 'Coins').start, part(doc, 'Coins').limit, part(doc, 'Pay').gives, doc.numbers[0].count, doc.title, doc.links[2].label]).toEqual([12_000, 1_000_000, 2500, 1500, '1,000 ways', '1,000 more']);
		});
		test('in words', () => {
			expect([link('two coins'), link('ten'), link('1 "ten-pound hammer"'), link('a coin'), link('a dozen eggs')]).toEqual([[2, 'coins', undefined], [10, undefined, undefined], [1, 'ten-pound hammer', undefined], [1, 'coin', undefined], [12, 'eggs', undefined]]);
			for (const line of ['two hundred coins', '5 thousand', '1M gold', 'ten-pound hammer', 'the rest', 'unlimited']) expect({ line, is: link(line) }).toEqual({ line, is: [`name ${line}`] });
			expect(link('a few coins')).toEqual(['name a few coins']);
		});
		test('a word behind the number never costs the number', () => {
			for (const words of ['each', 'per member', 'a head', 'in cash', 'of each', 'or so', 'on Sundays', 'CO2'])
				for (const [n, is] of [['70', 70], ['{Fee}', 'Fee'], ['1,500', 1500]] as const) {
					const { doc, mistakes } = read(`dial Fee: 6\nstore Purse\nPurse -> Box: ${n} ${words}`);
					expect({ n, words, mistakes, is: [doc.links[0].amount, doc.links[0].thing] }).toEqual({ n, words, mistakes: words === 'CO2' ? [] : [{ line: 3, why: n === '{Fee}' ? 'word' : 'name', what: `${n.replace(',', '')} ${words}` }], is: [is, words] });
				}
			// Named or not, the number stays.
			expect(read('store A\nA -> B: 5 coins 3 gems').doc.links[0].amount).toBe(5);
		});
		test('money, percent and packs', () => {
			expect([link('$70'), link('70\u20ac'), link('$1,500')]).toEqual([[70, '$', undefined], [70, '\u20ac', undefined], [1500, '$', undefined]]);
			expect([link('2 "200 g bags"'), link('2 500 g'), link('1 500 "in cash"')]).toEqual([[2, '200 g bags', undefined], [2500, 'g', undefined], [1500, 'in cash', undefined]]);
			expect([link('2 200 g bags'), link('33,3 coins'), link('1.000 coins')]).toEqual([['name 2 200 g bags'], ['word 33,3', 'word 3 coins'], ['word 1.000']]);
			const share = (line: string) => read(`Coin -> Flip?\nFlip? -> Heads: ${line}`);
			for (const [line, is] of [['40 percent', 40], ['1 out of 4', 25], ['one in every four', 25]] as const) expect({ line, is: share(line).doc.links[1].share, mistakes: share(line).mistakes }).toEqual({ line, is, mistakes: [] });
		});
		test('all of it, where that can be', () => {
			expect(read('source Rain: 6\nRain -> Barrel: all "CO 2"').doc.links[0]).toMatchObject({ all: true, thing: 'CO 2' });
			expect(link('all')).toEqual(['word all']);
		});
		test('what a link cannot say is named', () => {
			expect([link('2 every 3 rounds'), link('5 coins, 3 gems'), link('1 in {Sides}'), link('5 20')]).toEqual([['word 2 every 3 rounds'], ['word 3 gems'], ['word 1 in {Sides}'], ['word 5 20']]);
			// It gets dearer only where somebody pays.
			expect([link('20 coins, first 5, then +10'), link('+3 coins'), link('0 coins')]).toEqual([['word first 5'], ['word +3 coins'], ['word 0']]);
			expect(read('store Purse\nPurse -> What?\nWhat? -> Hat: first 20, then +10').mistakes).toEqual([{ line: 3, why: 'word', what: 'first 20, then +10' }]);
			expect(read('store Purse\nPurse -> What?\nWhat? -> Hat: 20 coins, first 5, then +10').mistakes).toEqual([]);
			expect(link('2 per round')).toEqual([2, undefined, undefined]);
			expect(link('2 coins each round')).toEqual([2, 'coins', undefined]);
			expect(link('2 "20-packs"')).toEqual([2, '20-packs', undefined]);
		});
		test('sliders name what they cannot do', () => {
			const dial = (line: string) => {
				const { doc, mistakes } = read(`A -> B\ndial P: ${line}`);
				const { value, min, max, step } = doc.dials[0];
				return mistakes.length ? mistakes.map(({ why, what }) => `${why} ${what}`) : [value, min, max, step];
			};
			for (const line of ['70 coins, 20-200 step 5', '70 coins, 20-200, step 5', '70 coins, between 20 and 200, step 5', '70 coins, 20 to 200 coins in steps of 5']) expect({ line, is: dial(line) }).toEqual({ line, is: [70, 20, 200, 5] });
			expect(dial('65 %, 5%-100%')).toEqual([65, 5, 100, 1]);
			expect(dial('70 coins, up to 200')).toEqual(['word up to 200']);
			for (const line of ['20-200 coins', '70 coins (20-200)', '1 in 6', '10k', '5 thousand']) expect({ line, is: dial(line) }).toEqual({ line, is: [`word ${line}`] });
			// 45 percent is not 45 coins.
			expect(read('store Tips\nTips -> Coins: {Tip}\ndial Tip: 45%').mistakes).toEqual([{ line: 2, why: 'word', what: '{Tip}' }]);
		});
	});
	test('a number in a name stays in the name', () => {
		const { doc, mistakes } = read('Work -> Purse -> Save 10 000\nGym -> 100 push-ups\nnumber a: rounds to 1 Save 10 000\nnumber b: rounds to 1 100 push-ups\nnumber c: Save 10 000 per round\nnumber d: rounds to 1 500 Purse\nrule Done: when Save 10 000 has 1, stop Work, "at 1 000"\nrule Rich: when Purse has 1 500, slow Work to 50%');
		expect(mistakes).toEqual([]);
		expect(doc.numbers.map(({ part, count }) => [part, count])).toEqual([['Save 10 000', 1], ['100 push-ups', 1], ['Save 10 000', undefined], ['Purse', 1500]]);
		expect([part(doc, 'Done').rule!.of, part(doc, 'Done').note, part(doc, 'Rich').rule!.than]).toEqual(['Save 10 000', 'at 1 000', 1500]);
		expect(readFlowText(writeFlowText(doc)).doc).toEqual(doc);
	});
	test('starts, limits and rules read numbers like everything else', () => {
		const { doc, mistakes } = read('round: 1 h\nstore Tank: start 2 dozen l, limit 50 000 l\nWork -> Tank\nrule Full: when Tank has 5,000, stop Work\nrule Busy: when Tank gets $1,500 daily, stop Work\nrule Slow: when Tank gets under 12 every day, open Work');
		expect(mistakes).toEqual([]);
		expect([part(doc, 'Tank').start, part(doc, 'Tank').limit]).toEqual([24, 50_000]);
		expect(['Full', 'Busy', 'Slow'].map((name) => [part(doc, name).rule!.than, !!part(doc, name).rule!.today])).toEqual([[5000, false], [1500, true], [12, true]]);
		for (const says of ['gets 12 every week', 'gets 12 weekly', 'gets 12 / week', 'gets 12 every hour', 'gets 12 every 2 days', 'gets 12 twice a day', 'has a few', 'gets 2 a night'])
			expect({ says, why: read(`round: 1 h\nWork -> Purse\nrule R: when Purse ${says}, stop Work`).mistakes.map(({ why }) => why) }).toEqual({ says, why: ['word'] });
		for (const says of ['limit 12, limit 20', 'start 3, start 5', 'limit 12 a day', 'limit 1M', 'limit 0']) expect({ says, why: read(`A -> B -> C\nstore B: ${says}`).mistakes.map(({ why }) => why) }).toEqual({ says, why: ['word'] });
		expect(read('A -> B -> C\nstore B: limit a few, start 5 to 10').mistakes.map(({ why }) => why)).toEqual(['word', 'word']);
		expect(read('A -> B\ndial P: 5 thousand coins, 0-10').mistakes).toEqual([{ line: 2, why: 'word', what: '5 thousand coins' }]);
	});
	test('half a time a day is every second day', () => {
		const tape = recordRun(read('round: 1 h\nlength: 10 days\nsource Rain: 0.5 times a day\nRain -> Tank').doc);
		expect(countAt(tape, tape.frames - 1, 1)).toBe(5);
		expect(read('round: 1 h\nsource Pay: 2.5 times a week\nPay -> Purse').mistakes).toEqual([]);
	});
	test('signs and prices in a name', () => {
		const text = 'Work -> Save $50 -> 100\n100 percent wool -> Hat: first aid kits\nnumber a: days to 1 Save $50\nnumber b: chance of 100\nnumber c: 100 percent wool per day\nrule Done: when Save $50 has 50, stop Work';
		const { doc, mistakes } = read(`round: 1 h\n${text}`);
		expect(mistakes).toEqual([]);
		expect([doc.links[2].thing, doc.numbers.map((one) => one.part), part(doc, 'Done').rule!.of]).toEqual(['first aid kits', ['Save $50', '100', '100 percent wool'], 'Save $50']);
		expect(readFlowText(writeFlowText(doc))).toEqual({ doc, mistakes: [] });
	});
	test('a cycle has a name that can stand behind "every"', () => {
		for (const name of ['100', '2nd act', 'round', '"a, b"']) expect({ name, is: read(`cycle: ${name}, 9 rounds\nA -> B`).mistakes.map(({ why }) => why) }).toEqual({ name, is: ['word'] });
		for (const name of ['x', 'a', 'times', 'day 2', 'constructor', 'half']) {
			const { doc, mistakes } = read(`cycle: ${name}, 9 rounds\nlength: 3 ${name}\nA -> B\nsource A: 5 every 2 ${name}\nrule R: when B gets 5 a ${name}, stop A\nnumber n: B per ${name}`);
			expect({ name, mistakes }).toEqual({ name, mistakes: [] });
			expect(readFlowText(writeFlowText(doc)).doc).toEqual(doc);
		}
		// A slider three times a day.
		const { doc } = read('round: 1 h\ndial Fee: 6\nsource Pills: {Fee}, 3 times a day\nPills -> Me');
		expect(readFlowText(writeFlowText(doc)).doc).toEqual(doc);
	});
	test('a year is twelve months, whatever a month is', () => {
		for (const [cycle, every, rounds] of [['year, 12 months', 'month', 1], ['year, 12 rounds', '3 months', 3], ['year, 52 weeks', 'week', 1], ['month, 4 weeks', 'week', 1], ['month, 28 days', 'day', 1], ['year, 4 rounds', '3 months', 1], ['hour, 12 rounds', '10 min', 2], ['season, 1,000 rounds', 'season', 1000]] as const) {
			const { doc, mistakes } = read(`cycle: ${cycle}\nPay -> Purse\nsource Pay: 5 every ${every}`);
			expect({ cycle, mistakes, is: roundsIn(doc, part(doc, 'Pay').every!.from, part(doc, 'Pay').every!.unit) }).toEqual({ cycle, mistakes: [], is: rounds });
			expect(readFlowText(writeFlowText(doc)).doc).toEqual(doc);
		}
		expect(read('round: 1,800 s\nA -> B').doc.round).toBe(1800);
		expect(read('A -> B\nrow Bus: every 1,000 rounds').doc.rows[0].every).toBe(1000);
	});
	test('a time that does not come out even in whole rounds is named', () => {
		const why = (line: string) => read(`round: 10 min\nlength: 3 days\nA -> B -> C\n${line}`).mistakes.map(({ why, what }) => `${why} ${what}`);
		expect([why('step B: takes 10-15 min'), why('step B: takes 15 min'), why('player Me: 8:00 = look 15'), why('row Bus: every 15 min'), why('source A: 1 every 10-15 min')]).toEqual([['uneven 10-15 min'], ['uneven 15 min'], ['uneven look 15'], ['uneven 15 min'], ['uneven 10-15 min']]);
		// A source keeps count of what is left over, and four hundred and five minutes are as good as four hundred.
		expect([why('source A: 1 every 15 min'), why('step B: takes 405 min'), why('step B: takes 10-30 min')]).toEqual([[], [], []]);
		// Twelve months, not twelve and a sixth.
		const { doc, mistakes } = read('round: 1 month\nlength: 1 year\nA -> B\nsource A: 1000 a year');
		const tape = recordRun(doc);
		expect([doc.length, mistakes, countAt(tape, tape.frames - 1, 1)]).toEqual([12, [], 1000]);
	});
	test('hours and visits are read whole or not at all', () => {
		const why = (line: string, head = 'round: 10 min\nlength: 3 days') => read(`${head}\nA -> B\n${line}`).mistakes.map(({ why }) => why);
		for (const line of ['source A: between 9:00 and 12:00, between 14:00 and 18:00', 'source A: between 9:00 and 12:00 and 14:00 and 18:00', 'row Shop: 9:00-12:00 and 14:00-18:00', 'row Shop: 9:00-12:00, 14:00-18:00', 'player Me: 8:00 and 18:00 = look 30', 'player Me: 8:00 = look 1 h 30 min', 'player Me: 8:00 = cook for 30 min', 'row X: every 1-3 h']) {
			expect({ line, why: why(line).length }).toEqual({ line, why: 1 });
		}
		for (const line of ['player Me: 12:30 Lunch = look 10, cook 30', 'player Me: 8 pm Dinner = look 1', 'row Shop: 9:00-17:00', 'source A: between 9:00 and 17:00']) expect({ line, why: why(line, 'cycle: day, 24 rounds') }).toEqual({ line, why: ['clock'] });
		expect([why('source A: between 10 and 20', ''), why('A -> C', 'day starts: 6:00'), why('A -> C', 'length: 3-5 days'), why('A -> C', 'round: 1 h\nround: 2 h'), why('A -> C', 'seed: abc'), why('source A: between 20 and 40', 'cycle: fight, 20 rounds'), why('A -> C', 'round: 10 min\ncycle: day, 24 rounds'), why('A -> C', 'length: 1.500 rounds')]).toEqual([['clock'], ['clock'], ['time'], ['twice'], ['word'], ['time'], ['time'], ['word']]);
	});
	test('what never comes in the whole run is named', () => {
		const why = (text: string) => read(`${text}\nA -> B`).mistakes.map(({ why, what }) => `${why} ${what}`);
		expect([why('round: 1 day\nlength: 12 months\nsource A: 1000 a year'), why('round: 1 week\nlength: 1 month\nsource A: 900 a month'), why('round: 1 day\nlength: 30 days\nsource A: 900 a month')]).toEqual([['late year'], ['late month'], []]);
	});
	test('a slider that says how often is no plain number', () => {
		const why = (line: string) => read(`round: 1 h\ndial Rate: 5 a day, 1-20\nstore Pot\nA -> Pot\n${line}`).mistakes.map(({ why, what }) => `${why} ${what}`);
		expect([why('source A: {Rate}'), why('Pot -> B: {Rate}'), why('source A: {Rate} a day')]).toEqual([['word {Rate}'], ['word {Rate}'], []]);
	});
	test('waiting for what nobody does is named', () => {
		const why = (says: string) => read(`round: 10 min\nA -> B\nplayer Me: 8:00 = look 30, cook 30\nsource A: 1 every 1 h, while ${says}`).mistakes.map(({ why, what }) => `${why} ${what}`);
		expect([why('look or cook'), why('look and cook'), why('not cook')]).toEqual([[], ['nobody look and cook'], ['nobody not cook']]);
		expect(read('A -> B -> C\nstore B: start 20, limit 12').mistakes.map(({ why, what }) => `${why} ${what}`)).toEqual(['full start 20']);
	});
	test('a name behind a time may start with any word', () => {
		const map = (line: string) => read(`round: 10 min\nA -> B\ndoing walk: On the way\n${line}`);
		for (const name of ['To school', 'To the beach', 'And a movie', 'Or a nap', 'Every child home', '\u00bfSiesta?', '\u00a1A comer!', '\u{1f1f9}\u{1f1ed} class', '#1 round']) {
			const { doc, mistakes } = map(`player Ana: 8:00 ${name} = walk 30\nrow Bus: 7:00-8:00 ${name}; 17:00-18:00 Home`);
			expect({ name, mistakes, visits: doc.players[0].visits.map((visit) => visit.name), bars: doc.rows[0]?.bars.map((bar) => bar.name) }).toEqual({ name, mistakes: [], visits: [name], bars: [name, 'Home'] });
		}
		for (const rest of ['and 18', 'to 9', 'to noon', '- 9', ', 14', 'every 2 h', 'every other day', 'each Monday', 'until 10', '\u2013 9', '& 9', 'and at 18', 'and again at 18', 'then 18', 'and six', '| 18', '\u2212 9', 'every Sat', 'every few hours', '(and 18)', 'p.m.', 'p. m.', 'in the evening', '18']) expect({ rest, why: map(`player Ana: 8:00 ${rest} = walk 30`).mistakes.map(({ why }) => why) }).toEqual({ rest, why: ['time'] });
		for (const bar of ['1:00-6:00 p.m.', '9:00-12:00 14-18', '9:00-12:00 and again 14-18', '9:00-12:00 | 14-18', '9:00-12:00 and Sat 10-14']) expect({ bar, why: map(`row Shop: ${bar}`).mistakes.map(({ why }) => why) }).toEqual({ bar, why: ['time'] });
	});
	test('a mistake says what helps', () => {
		const why = (text: string) => read(text).mistakes.map(({ why, what }) => `${why} ${what}`);
		// Quotes help a name, and make a number that is no name one of something.
		expect([why('store A\nA -> B: 1 free coffee'), why('store A\nA -> B: 0 coins'), why('store A\nA -> B: "0" coins'), why('store A\nA -> B: 1 "7"')]).toEqual([['name 1 free coffee'], ['word 0'], ['word "0" coins'], []]);
		// No limit, so nothing is more than fits in.
		expect(why('A -> B -> C\nstore B: limit 0, start 5')).toEqual(['word limit 0']);
		expect([why('round: 1 min\nlength: 30 days\nsource A: 1 every 1 year\nA -> B'), why('round: 1 min\nlength: 30 days\nsource A: 1 every 2 months\nA -> B')]).toEqual([['far 1 year'], ['late 2 months']]);
	});
	test('a name with a number that stands on another line is a name', () => {
		for (const line of ['number bikes: rounds to 1 Buy 2 bikes', 'chart P: Purse, marks Buy 2 bikes', 'rule R: when Buy 2 bikes has 3, stop Pay']) expect({ line, mistakes: read(`Pay -> Purse\nPurse -> Buy 2 bikes\n${line}`).mistakes }).toEqual({ line, mistakes: [] });
		expect(read('Pay -> Purse\nPurse -> Buy 2 bikes').mistakes.map(({ why }) => why)).toEqual(['name']);
	});
	test('other arrows and a forgotten colon are no names', () => {
		const why = (text: string) => read(text).mistakes.map(({ why }) => why);
		for (const arrow of ['-->', '->>', '=->', '...>']) expect({ arrow, why: why(`Rain ${arrow} Barrel: 5\nTap -> Barrel`) }).toEqual({ arrow, why: ['link'] });
		expect([why('source Rain 2 every 3 rounds\nRain -> Barrel'), why('goal One meal per person\nPot -> One meal per person')]).toEqual([['name'], []]);
		for (const line of ['Purse -> Hat 20 coins', 'Purse -> Hat (20 coins)', 'source Guests 5 a day', 'store Barrel 12']) expect({ line, why: why(`store Purse\nRain -> Barrel\n${line}`) }).toEqual({ line, why: ['name'] });
		expect([why('Purse -> Walk 5 km\ngoal Walk 5 km'), why('A -> B\nstore Level 2'), why('Purse -> "Hat 20 coins"')]).toEqual([[], [], []]);
	});
	test('a share needs a chance to come from', () => {
		const says = (text: string) => read(text).mistakes.map(({ line, why, what }) => `${line} ${why} ${what}`);
		expect(says('store Coins\nCoins -> Savings: 10%\nCoins -> Rent: 90%')).toEqual(['2 after 10%', '3 after 90%']);
		expect(says('source Rain\nRain -> Field: 80%')).toEqual(['2 after 80%']);
		expect(says('Rain -> Field: 80%')).toEqual(['1 fed Rain']);
		expect(says('Fish -> Bite?\nchance Bite?\nBite? -> Pearls: 10\nBite? -> Boots: 90')).toEqual(['3 odds Bite?']);
		// Half and half needs no number, and all of it neither.
		expect(says('Coin -> Flip\nchance Flip\nFlip -> Heads\nFlip -> Tails')).toEqual([]);
		expect(says('Key -> Box\nchance Box\nBox -> Gems: 10 gems')).toEqual([]);
	});
	test('an arrow that can carry nothing is named, and drawn as a remark', () => {
		const { doc, mistakes } = read('Work -> Coins -> Stall\ngoal Stall\nsource Work\nStall -> Work: "more people"');
		expect(mistakes).toEqual([{ line: 4, why: 'link', what: 'Stall -> Work' }]);
		expect(doc.links[2]).toMatchObject({ remark: true, label: 'more people' });
	});
	test('one in six, in words and with a prize', () => {
		const { doc, mistakes } = read('Dice -> Lucky?\nLucky? -> Gems: one in six, 10 gems\nLucky? -> Nothing');
		expect(mistakes).toEqual([]);
		expect(doc.links[1]).toMatchObject({ amount: 10, thing: 'gems' });
		expect(doc.links[1].share).toBeCloseTo(100 / 6);
		expect(readFlowText(writeFlowText(doc)).doc).toEqual(doc);
	});
	test('a part in quotes at the end of a rule is stopped too', () => {
		const { doc, mistakes } = read('Guests -> Pot\n"Rain, wind" -> Pot\nrule Full: when Pot has 5, stop Guests, "Rain, wind", "it is full"');
		expect(mistakes).toEqual([]);
		expect([part(doc, 'Full').rule!.on, part(doc, 'Full').note]).toEqual([['Guests', 'Rain, wind'], 'it is full']);
	});
	test('a loop may be one line', () => {
		const { doc, mistakes } = read('loop Visit:\n- Look -> Serve (at 2 1) -> Cook ..> Look: again');
		expect(mistakes).toEqual([]);
		expect(doc.loop!.steps.map((step) => step.name)).toEqual(['Look', 'Serve', 'Cook']);
		expect(doc.loop!.links.map(({ from, to, remark }) => [from, to, !!remark])).toEqual([['Look', 'Serve', false], ['Serve', 'Cook', false], ['Cook', 'Look', true]]);
	});
	test('a row for a part with a number in its name, wherever the part stands', () => {
		const { doc, mistakes } = read('round: 1 h\nrow Sales: Shop 2\nrow Open: 9:00-17:00\nGuests -> Shop 2\nrow Lost: Shop 3\nrow Gone: Nobody');
		expect(mistakes).toEqual([{ line: 5, why: 'time', what: 'Shop 3' }, { line: 6, why: 'part', what: 'Nobody' }]);
		expect(doc.rows.map((row) => row.of ?? row.bars.length)).toEqual(['Shop 2', 1]);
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
		for (const odd of ['.NET', '- tasks', '<3 likes', 'Draft -', 'Walk 5 km', 'Hat (20 coins)', 'One meal per person', '#support', '// later', 'Raw → Clean', '5” pipe', 'a "b" c', 'x'.repeat(90)]) {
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
	const more = `${source}\ncycle: day\ndoing cook: At the stove\nplayer Quick: 12:30 Lunch = look 10, cook 30\nsource Fans: 1 every 10 min, while cook\nFans -> Coins\nWhat next? -> Song: 20 coins, first 5, then +10\nloop One visit:\n- Look -> Serve: who is here?`;
	expect(readFlowText(more).mistakes).toEqual([]);
	expect(readFlowText('length: 60 rounds\ncycle: fight, 20 rounds\nsource Rain: 2 every 3 rounds, at 2 3\nstore Barrel: at 2 4\nRain -> Barrel').mistakes).toEqual([]);
});

/** Maps the way people write them, thrown together. Always the same ones. */
function madeUp(seed: number): string {
	let at = seed;
	const pick = (n: number) => {
		at = (Math.imul(at ^ (at >>> 15), 0x2c1b3c6d) + 0x9e3779b9) | 0;
		return ((at ^ (at >>> 13)) >>> 0) % n;
	};
	const one = <T>(list: readonly T[]): T => list[pick(list.length)];
	const names = ['Rain', 'Coins', 'Shop 2', 'แขก', 'Café con leche', '"Rain, wind"', 'Bite?', 'Days of 3', 'House #4', 'in the box', '"5 -> 6"', 'Tuna 50%'].sort(() => pick(2) - 0.5);
	const clock = pick(3);
	const head = [clock === 1 ? `round: ${one(['10 s', '1 min', '10 min', '1 h', '1 day', '7 days', '1 month'])}` : clock === 2 ? `cycle: ${one(['fight, 20 rounds', 'day, 24 rounds', 'boss fight, 7 rounds'])}` : '', `length: ${one(['30 rounds', '100 rounds', '7 rounds'])}`, pick(2) ? 'dial Price: 20 coins, 5-1,000 step 5' : ''];
	const time = () => (clock === 1 ? `${one(['', '2 ', '1-3 '])}${one(['months', 'months', 'years'])}` : one(['3 rounds', '1-4 rounds', '7 rounds']));
	const sources = names.slice(0, 2 + pick(2));
	const middle = names.slice(sources.length, sources.length + 2 + pick(3));
	const ends = names.slice(sources.length + middle.length, sources.length + middle.length + 2);
	const kinds = middle.map(() => one(['store', 'step', 'chance', 'choice']));
	const lines = [
		...sources.map((name) => `source ${name}: ${one(['1', '2', '12', '1,200'])} every ${time()}${one(['', ', chance 1 in 3', ', chance 12.5%', ', planned', ', "a note, with a comma"'])}`),
		...middle.map((name, i) => `${kinds[i]} ${name}${kinds[i] === 'store' ? one([': limit 12', ': start 3, limit 100', '', ': 18 kinds']) : kinds[i] === 'step' ? `: takes ${time()}` : ''}`),
		...ends.map((name) => `${one(['goal', 'exit'])} ${name}`),
		`rule Gate: when ${one(middle)} ${one(['over 5', 'has 5', 'under 3', clock === 2 ? 'gets under 5 a day' : 'has 7'])}, ${one(['stop', 'open', 'slow'])} ${sources[0]}`
	].map((line) => (/, slow /.test(line) ? `${line} to 1 in 4` : line));
	const links = [
		...sources.map((name) => `${name} -> ${one(middle)}${one(['', ': 1', ': 3 coins', ': coins', ''])}`),
		...middle.flatMap((name, i) => [...middle.slice(i + 1), ...ends].slice(0, 2).map((to, k) => `${name} -> ${to}${kinds[i] === 'chance' ? one([': 1 in 3', ': 12.5% coins', ': 45%, 3 gems', '']) : one([': 5', '', ': two coins', ': 20 coins, first 5, then +10', pick(2) && head[2] ? ': {Price} coins' : ': 2 "in a box"'])}`)),
		`${ends[0]} ..> ${sources[0]}: "helps, 50%"`
	];
	return [...head, ...lines, ...links].filter(Boolean).join('\n');
}
test('300 made-up maps come back from their own text exactly as they were, and add up', () => {
	const seen = new Set<string>();
	for (let seed = 1; seed <= 300; seed++) {
		const text = madeUp(seed * 7919);
		const { doc, mistakes } = readFlowText(text);
		for (const { why } of mistakes) seen.add(why);
		const back = readFlowText(writeFlowText(doc));
		if (JSON.stringify(back.doc) !== JSON.stringify(doc)) expect({ text, written: writeFlowText(doc), doc: back.doc }).toEqual({ text, written: '', doc });
		const net = readyToRun(doc);
		const state = startRun(net);
		const made = net.parts.map(() => 0);
		while (state.round < net.rounds) {
			const before = Float64Array.from(state.have);
			playRound(net, state);
			net.parts.forEach((one, i) => {
				const sum = (list: Int32Array) => list.reduce((all, l) => all + state.moved[l], 0);
				const out = sum(net.outs[i]);
				if (one.kind === 'source' && out > net.gives[i]) expect({ text, gives: net.gives[i] }).toEqual({ text, gives: out });
				if (one.kind === 'store' && !one.kinds && state.have[i] !== before[i] + sum(net.ins[i]) - out) expect({ text, have: state.have[i] }).toEqual({ text, have: before[i] + sum(net.ins[i]) - out });
				if (state.have[i] < 0 || state.have[i] > net.limit[i]) expect({ text, have: state.have[i] }).toEqual({ text, have: -1 });
				made[i] += out;
			});
		}
	}
	// What they are made of is meant to be right, so only what luck puts together is ever named.
	expect([...seen].filter((why) => !['fed', 'whole', 'share', 'dial', 'word', 'odds', 'link', 'part', 'short', 'uneven', 'late', 'far', 'player'].includes(why))).toEqual([]);
});
