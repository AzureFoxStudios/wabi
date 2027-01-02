import { describe, expect, test } from 'bun:test';
import { startFlow, step as oldStep } from '$lib/whiteboard/flowSim';
import type { FlowMap } from '$lib/whiteboard/flowMap';
import { copyState, countOf, passOver, playRound, quietRounds, readyToRun, roll, startRun, type FlowNet, type FlowState } from './engine';
import { recordRun } from './tape';
import { readFlowText } from './text';
import { emptyDoc, type FlowChoices, type FlowDoc, type Link, type Part } from './types';

const map = (parts: (Partial<Part> & Pick<Part, 'id' | 'kind'>)[], links: (Partial<Link> & Pick<Link, 'from' | 'to'>)[], more: Partial<FlowDoc> = {}): FlowDoc => ({
	...emptyDoc(),
	parts: parts.map((part) => ({ name: part.id, ...part })),
	links: links.map((link, i) => ({ id: `l${String(i).padStart(3, '0')}`, amount: 1, ...link })),
	...more
});
const play = (doc: FlowDoc, rounds: number, choices: FlowChoices = {}): { net: FlowNet; state: FlowState } => {
	const net = readyToRun(doc, choices);
	const state = startRun(net);
	for (let i = 0; i < rounds; i++) playRound(net, state);
	return { net, state };
};
const has = (run: { net: FlowNet; state: FlowState }, id: string) => run.state.have[run.net.index.get(id)!];
const seeded = (seed: number) => {
	let n = 0;
	return (most: number) => Math.floor(roll(seed, 77, n++, 0) * most);
};

/** A random map of the five old kinds, both ways of writing it down. */
function oldMap(seed: number): { doc: FlowDoc; old: FlowMap } {
	const pick = seeded(seed);
	const kinds = ['source', 'store', 'step', 'exit', 'goal'] as const;
	const parts = Array.from({ length: 3 + pick(8) }, (_, i) => {
		const kind = i === 0 ? 'source' : i === 1 ? 'store' : kinds[pick(5)];
		return { id: `p${i}`, kind, start: kind === 'store' ? pick(6) : undefined, limit: kind === 'store' && pick(2) ? 1 + pick(9) : undefined, gives: kind === 'source' ? pick(5) : undefined };
	});
	const links: { from: string; to: string; amount: number }[] = [];
	for (let i = 0; i < 2 + pick(14); i++) {
		const a = parts[pick(parts.length)];
		const b = parts[pick(parts.length)];
		if (a === b || a.kind === 'exit' || a.kind === 'goal' || b.kind === 'source') continue;
		if (links.some((link) => link.from === a.id && link.to === b.id)) continue;
		links.push({ from: a.id, to: b.id, amount: 1 + pick(4) });
	}
	// The old game goes by link id, the new one by names.
	links.sort((a, b) => (`${a.from}\n${a.to}` < `${b.from}\n${b.to}` ? -1 : 1));
	const doc = map(parts, links);
	const old: FlowMap = { parts: new Map(), links: [], outs: new Map(), ins: new Map() };
	for (const part of parts) {
		const limit = part.limit ?? Infinity;
		old.parts.set(part.id, { id: part.id, role: part.kind, start: Math.min(part.start ?? 0, limit), limit, rate: part.gives ?? 1 });
	}
	for (const link of doc.links) {
		const path = { id: link.id, from: link.from, to: link.to, amount: link.amount as number };
		old.links.push(path);
		(old.outs.get(path.from) ?? old.outs.set(path.from, []).get(path.from)!).push(path);
		(old.ins.get(path.to) ?? old.ins.set(path.to, []).get(path.to)!).push(path);
	}
	return { doc, old };
}

describe('old maps', () => {
	test('play exactly as they did', () => {
		for (let seed = 1; seed <= 400; seed++) {
			const { doc, old } = oldMap(seed);
			const net = readyToRun(doc);
			const state = startRun(net);
			let before = startFlow(old);
			for (let round = 1; round <= 40; round++) {
				before = oldStep(old, before);
				playRound(net, state);
				const counts = Object.fromEntries([...before.have].map(([id]) => [id, state.have[net.index.get(id)!]]));
				const moved = Object.fromEntries(net.links.map((link, l) => [link.id, state.moved[l]]).filter(([, n]) => n));
				expect({ seed, round, counts, moved }).toEqual({ seed, round, counts: Object.fromEntries(before.have), moved: Object.fromEntries(before.moved) });
			}
		}
	});
});

/** A random map with everything in it. */
function newMap(seed: number): FlowDoc {
	const pick = seeded(seed * 31 + 7);
	const kinds = ['source', 'store', 'step', 'chance', 'choice', 'exit', 'goal', 'store'] as const;
	const parts: (Partial<Part> & Pick<Part, 'id' | 'kind'>)[] = Array.from({ length: 5 + pick(7) }, (_, i) => {
		const kind = i < 2 ? 'source' : i === 2 ? 'store' : kinds[pick(8)];
		const long = 1 + pick(20);
		return {
			id: `p${i}`, kind,
			...(kind === 'source' ? { gives: 1 + pick(3), every: { from: long, to: long + pick(3) * 5, unit: 'round' as const }, odds: pick(2) ? 100 : 30, hours: pick(3) ? undefined : ([10, 10 + pick(40)] as [number, number]), during: pick(3) ? undefined : ['a'] } : {}),
			...(kind === 'store' ? { start: pick(4), limit: pick(2) ? 3 + pick(20) : 0, kinds: pick(4) ? undefined : 6 } : {}),
			...(kind === 'step' && pick(2) ? { takes: { from: 1 + long, to: 1 + long + pick(3) * 4, unit: 'round' as const } } : {})
		};
	});
	const links: (Partial<Link> & Pick<Link, 'from' | 'to'>)[] = [];
	for (let i = 0; i < 4 + pick(14); i++) {
		const a = parts[pick(parts.length)];
		const b = parts[pick(parts.length)];
		if (a === b || a.kind === 'exit' || a.kind === 'goal' || b.kind === 'source' || links.some((link) => link.from === a.id && link.to === b.id)) continue;
		links.push({ from: a.id, to: b.id, amount: 1 + pick(4), share: a.kind === 'chance' ? 20 + pick(40) : undefined, first: pick(4) ? undefined : 1, more: pick(4) ? undefined : 1 });
	}
	if (pick(2)) {
		parts.push({ id: 'rule', kind: 'rule', rule: { of: 'p2', when: (['over', 'under', 'has'] as const)[pick(3)], today: pick(2) === 1, than: pick(8), then: (['slow', 'stop', 'open'] as const)[pick(3)], speed: 25, on: ['p0', `p${pick(parts.length)}`] } });
	}
	return map(parts, links, {
		cycle: { name: 'day', rounds: 60 }, length: 6, seed,
		doings: [{ key: 'a', says: '' }, { key: 'b', says: '' }],
		players: [{ name: 'One', visits: [{ at: 5, name: '', does: [{ doing: 'a', rounds: 8 }, { doing: 'b', rounds: 4 }] }, { at: 50, name: '', does: [{ doing: 'a', rounds: 15 }] }] }]
	});
}

describe('passing over quiet rounds', () => {
	test('gives the same run as playing them', () => {
		let passed = 0;
		for (let seed = 1; seed <= 500; seed++) {
			const doc = newMap(seed);
			const net = readyToRun(doc);
			const slow = startRun(net);
			const quick = startRun(net);
			while (quick.round < 360) {
				const moved = playRound(net, quick);
				playRound(net, slow);
				if (!moved) {
					const quiet = Math.min(quietRounds(net, quick), 360 - quick.round);
					if (quiet > 0) {
						passOver(net, quick, quiet);
						passed += quiet;
						for (let i = 0; i < quiet; i++) expect({ seed, round: slow.round, moved: playRound(net, slow) }).toEqual({ seed, round: slow.round - 1, moved: false });
					}
				}
				for (const field of ['have', 'spare', 'held', 'wait', 'paid', 'fresh', 'job', 'long', 'worked', 'today', 'got', 'need', 'clock', 'moved'] as const)
					expect({ seed, round: slow.round, field, is: [...quick[field]] }).toEqual({ seed, round: slow.round, field, is: [...slow[field]] });
			}
		}
		expect(passed).toBeGreaterThan(20_000);
	}, 20_000);

	test('steps in each other\u2019s way: passing over is the same as playing there too', () => {
		const same = (doc: FlowDoc, name: unknown) => {
			const net = readyToRun(doc);
			const [quick, slow] = [startRun(net), startRun(net)];
			while (quick.round < 300) {
				if (!playRound(net, quick)) passOver(net, quick, Math.min(quietRounds(net, quick), 300 - quick.round));
				while (slow.round < quick.round) playRound(net, slow);
				expect({ name, round: quick.round, is: [...quick.have, ...quick.worked, ...quick.job] }).toEqual({ name, round: slow.round, is: [...slow.have, ...slow.worked, ...slow.job] });
			}
		};
		same(readFlowText('store F1: start 7\nstore F2: start 33\nstore X0: limit 9, start 1\nstore X1: limit 9, start 4\nstep S0\nstep S1: takes 5 rounds\nstep S2: takes 8 rounds\nsource W: 3 every 30 rounds, chance 50%\nW -> X0\nF1 -> S0: 1\nF2 -> S1: 2\nF2 -> S2: 2\nS0 -> X1: 6\nS2 -> X0: 1\nS1 -> X0: 2\nS2 -> X1: 6\nS0 -> X0: 4').doc, 'found');
		// Full stores that pass things round while something else pushes in, and a jar that opens in the very round.
		for (const text of [
			'store A: start 5, limit 5\nstore B: start 5, limit 5\nsource C: 2 every 2 rounds\nA -> B\nB -> A\nC -> A',
			'source C: 2\nstore A: limit 1\nstore B: start 3, limit 5\nC -> B\nA -> B\nB -> A\ngoal D\nrule R: when D under 3, slow C to 7%',
			'round: 10 min\nsource Fans: 1 every 2 h\nFans -> Seen\nstore Jar: start 100, while look\nplayer Me: 8:10 Morning = look 30\nJar -> Coins: 5',
			'round: 1 day\nlength: 28 days\nsource Pay: 900 a week\nstore Purse\nPay -> Purse\nPurse -> Rent: 1000\nrule Payday: when Purse gets 900 a day, stop Purse',
			'store Dough: start 1\nstore Shop: start 50\nDough -> Oven\nstep Oven: takes 40 rounds\nOven -> Bread\nShop -> Sold: 1\nrule R: when Oven has 1, open Sold'
		]) same(readFlowText(text).doc, text);
		for (let seed = 1; seed <= 700; seed++) {
			const pick = seeded(seed);
			const parts: (Partial<Part> & { id: string; kind: Part['kind'] })[] = [];
			const links: (Partial<Link> & { from: string; to: string })[] = [];
			for (let i = 0; i < 3; i++) parts.push({ id: `x${i}`, kind: 'store', limit: 4 + pick(8), start: pick(5) }, { id: `f${i}`, kind: 'store', start: 5 + pick(30) });
			for (let i = 0; i < 2 + pick(3); i++) {
				parts.push({ id: `s${i}`, kind: 'step', ...(pick(2) ? { takes: { from: 1 + pick(9), to: 10, unit: 'round' } } : {}) });
				links.push({ from: `f${pick(3)}`, to: `s${i}`, amount: 1 + pick(3) });
				for (let k = 0; k < 1 + pick(3); k++) links.push({ from: `s${i}`, to: `x${pick(3)}`, amount: 1 + pick(6) });
			}
			parts.push({ id: 'w', kind: 'source', gives: 1 + pick(3), odds: 50, every: { from: 5 + pick(30), to: 40, unit: 'round' } }, { id: 'out', kind: 'exit' }, { id: 'r', kind: 'rule', rule: { of: 'x0', when: 'over', than: 3, then: 'slow', speed: 30, on: ['x1', 's0'] } });
			links.push({ from: 'w', to: 'x0' });
			if (pick(2)) links.push({ from: 'x1', to: 'out' });
			same(map(parts, links, { length: 300, seed }), seed);
		}
	}, 20_000);
	test('nothing is ever made out of nothing or below zero', () => {
		for (let seed = 1; seed <= 300; seed++) {
			const net = readyToRun(newMap(seed));
			const state = startRun(net);
			for (let i = 0; i < 360; i++) {
				playRound(net, state);
				for (const field of ['have', 'spare', 'held', 'wait', 'paid', 'job', 'clock'] as const) for (const n of state[field]) expect(n).toBeGreaterThanOrEqual(0);
				net.parts.forEach((part, p) => {
					if (part.kind === 'store') expect(state.have[p]).toBeLessThanOrEqual(net.kinds[p] || net.limit[p]);
				});
			}
		}
	});
});

describe('chance', () => {
	const doc = map(
		[{ id: 'fish', kind: 'source' }, { id: 'pearl?', kind: 'chance' }, { id: 'pearls', kind: 'goal' }, { id: 'finds', kind: 'goal' }],
		[{ from: 'fish', to: 'pearl?' }, { from: 'pearl?', to: 'pearls', share: 40 }, { from: 'pearl?', to: 'finds', share: 25 }]
	);
	test('gets close to its share over many rounds, and the rest is gone', () => {
		const run = play(doc, 20_000);
		expect(has(run, 'pearls') / 20_000).toBeCloseTo(0.4, 1);
		expect(Math.abs(has(run, 'pearls') / 20_000 - 0.4)).toBeLessThan(0.015);
		expect(Math.abs(has(run, 'finds') / 20_000 - 0.25)).toBeLessThan(0.015);
	});
	test('the same seed gives the same run, another seed another', () => {
		expect(has(play(doc, 500), 'pearls')).toBe(has(play(doc, 500), 'pearls'));
		const all = new Set([1, 2, 3, 4, 5, 6].map((seed) => has(play(doc, 500, { seed }), 'pearls')));
		expect(all.size).toBeGreaterThan(3);
	});
	test('a full store does not get it to roll again', () => {
		const full = map(
			[{ id: 'in', kind: 'source' }, { id: 'q', kind: 'chance' }, { id: 'a', kind: 'store', limit: 3 }, { id: 'b', kind: 'goal' }],
			[{ from: 'in', to: 'q' }, { from: 'q', to: 'a', share: 50 }, { from: 'q', to: 'b', share: 50 }]
		);
		const run = play(full, 400);
		expect(has(run, 'a')).toBe(3);
		expect(has(run, 'b')).toBeLessThan(20);
	});
	test('many at once still go by share', () => {
		const many = map(
			[{ id: 'in', kind: 'source', gives: 100_000 }, { id: 'q', kind: 'chance' }, { id: 'a', kind: 'goal' }],
			[{ from: 'in', to: 'q', amount: 100_000 }, { from: 'q', to: 'a', share: 10 }]
		);
		expect(has(play(many, 3), 'a') / 200_000).toBeCloseTo(0.1, 2);
	});
});

describe('time', () => {
	const clocked = { round: 60, cycle: { name: 'day', rounds: 1440 }, length: 3 };
	test('one every 6 hours into a store of 4 is full after 24 hours', () => {
		const doc = map([{ id: 'pots', kind: 'source', every: { from: 6, to: 6, unit: 'h' } }, { id: 'waiting', kind: 'store', limit: 4 }], [{ from: 'pots', to: 'waiting' }], clocked);
		expect(has(play(doc, 1439), 'waiting')).toBe(3);
		expect(has(play(doc, 1440), 'waiting')).toBe(4);
		expect(has(play(doc, 4000), 'waiting')).toBe(4);
	});
	test('a step works as long as it says, one after the other', () => {
		const doc = map(
			[{ id: 'wood', kind: 'store', start: 10 }, { id: 'saw', kind: 'step', takes: { from: 5, to: 5, unit: 'min' } }, { id: 'planks', kind: 'goal' }],
			[{ from: 'wood', to: 'saw', amount: 2 }, { from: 'saw', to: 'planks' }],
			clocked
		);
		const made: number[] = [];
		const net = readyToRun(doc);
		const state = startRun(net);
		for (let i = 1; i <= 60; i++) {
			const before = state.have[2];
			playRound(net, state);
			if (state.have[2] > before) made.push(i);
		}
		expect(made.length).toBe(5);
		for (let i = 1; i < made.length; i++) expect(made[i] - made[i - 1]).toBeGreaterThanOrEqual(5);
	});
	test('opening hours, past midnight too', () => {
		const doc = map([{ id: 'owls', kind: 'source', hours: [22 * 60, 2 * 60] }, { id: 'seen', kind: 'goal' }], [{ from: 'owls', to: 'seen' }], clocked);
		expect(has(play(doc, 1440), 'seen')).toBe(240);
	});
	test('a source varies between its two ends', () => {
		const doc = map([{ id: 'guests', kind: 'source', every: { from: 2, to: 6, unit: 'round' } }, { id: 'in', kind: 'goal' }], [{ from: 'guests', to: 'in' }]);
		expect(Math.abs(has(play(doc, 40_000), 'in') - 10_000)).toBeLessThan(200);
	});
});

describe('prices and choices', () => {
	const shop = (choices: FlowChoices = {}, rounds = 400) =>
		play(
			map(
				[{ id: 'work', kind: 'source' }, { id: 'coins', kind: 'store' }, { id: 'what', kind: 'choice' }, { id: 'land', kind: 'step' }, { id: 'fields', kind: 'goal' }, { id: 'hats', kind: 'goal' }],
				[{ from: 'work', to: 'coins' }, { from: 'coins', to: 'what' }, { id: 'toLand', from: 'what', to: 'land', amount: 60, first: 20 }, { from: 'land', to: 'fields' }, { id: 'toHat', from: 'what', to: 'hats', amount: 15 }]
			),
			rounds,
			choices
		);
	test('the first one is cheap and only the first', () => {
		const run = shop({ picks: { what: 'toLand' } }, 200);
		// 20 + 60 + 60 = 140, the next at 200 still has to be paid and built.
		expect(has(run, 'fields')).toBe(3);
		expect(has(run, 'hats')).toBe(0);
	});
	test('in turn takes one after the other', () => {
		const run = shop({}, 300);
		expect(Math.abs(has(run, 'fields') - has(run, 'hats'))).toBeLessThanOrEqual(1);
		expect(has(run, 'fields')).toBeGreaterThan(2);
	});
	test('a price that goes up each time', () => {
		const run = play(
			map([{ id: 'coins', kind: 'store', start: 100 }, { id: 'stall', kind: 'step' }, { id: 'stalls', kind: 'goal' }], [{ from: 'coins', to: 'stall', amount: 10, more: 5 }, { from: 'stall', to: 'stalls' }]),
			300
		);
		// 10 + 15 + 20 + 25 = 70, the next is 30.
		expect(has(run, 'stalls')).toBe(5);
	});
});

describe('rules', () => {
	test('after 20 in a day everything comes in slower, and the next day it is over', () => {
		const doc = map(
			[{ id: 'work', kind: 'source' }, { id: 'coins', kind: 'store' }, { id: 'pace', kind: 'rule', rule: { of: 'coins', when: 'has', today: true, than: 20, then: 'slow', speed: 25, on: ['work'] } }],
			[{ from: 'work', to: 'coins' }],
			{ cycle: { name: 'day', rounds: 100 }, length: 2 }
		);
		expect(has(play(doc, 20), 'coins')).toBe(20);
		expect(has(play(doc, 100), 'coins')).toBe(40);
		expect(has(play(doc, 120), 'coins')).toBe(60);
		expect(has(play(doc, 100, { off: ['pace'] }), 'coins')).toBe(100);
	});
	test('opens a part only when there is enough', () => {
		const doc = map(
			[{ id: 'work', kind: 'source' }, { id: 'coins', kind: 'store' }, { id: 'gate', kind: 'rule', rule: { of: 'coins', when: 'has', than: 30, then: 'open', speed: 100, on: ['fair'] } }, { id: 'fair', kind: 'source' }, { id: 'visitors', kind: 'goal' }],
			[{ from: 'work', to: 'coins' }, { from: 'fair', to: 'visitors' }]
		);
		expect(has(play(doc, 30), 'visitors')).toBe(0);
		expect(has(play(doc, 40), 'visitors')).toBe(10);
	});
});

describe('collections and what is not built', () => {
	test('a collection fills with new kinds and gives only doubles', () => {
		const doc = map(
			[{ id: 'dig', kind: 'source' }, { id: 'finds', kind: 'store', kinds: 16 }, { id: 'swap', kind: 'step' }, { id: 'coins', kind: 'goal' }],
			[{ from: 'dig', to: 'finds' }, { from: 'finds', to: 'swap', amount: 2 }, { from: 'swap', to: 'coins' }]
		);
		const run = play(doc, 400);
		expect(has(run, 'finds')).toBe(16);
		expect(Math.abs(has(run, 'coins') - (400 - 16) / 2)).toBeLessThanOrEqual(3);
	});
	test('leaves out what is only planned', () => {
		const doc = map([{ id: 'a', kind: 'source' }, { id: 'b', kind: 'source', planned: true }, { id: 'g', kind: 'goal' }], [{ from: 'a', to: 'g' }, { from: 'b', to: 'g' }]);
		expect(has(play(doc, 10), 'g')).toBe(20);
		expect(has(play(doc, 10, { built: true }), 'g')).toBe(10);
	});
});

describe('the clock and the cycle', () => {
	test('a shop is open every day of the week', () => {
		const { doc } = readFlowText('round: 1 h\ncycle: week, 7 days\nlength: 2 weeks\nsource Shop: 1 every 1 h, between 9:00 and 17:00\nShop -> Sold');
		expect(has(play(doc, 14 * 24), 'Sold')).toBe(14 * 8);
	});
	test('and in every shift of eight hours that it falls into', () => {
		const { doc } = readFlowText('round: 1 h\ncycle: shift, 8 h\nlength: 9 shifts\nsource Shop: 1 every 1 h, between 9:00 and 17:00\nShop -> Sold');
		expect(has(play(doc, 3 * 24), 'Sold')).toBe(3 * 8);
	});
	test('quiet rounds are passed over without a cycle too', () => {
		const { doc } = readFlowText('length: 1000 rounds\nsource Drip: 1 every 100 rounds\nDrip -> Sea\nrule R: when Sea gets 1 a round, stop Drip');
		const net = readyToRun(doc);
		const quick = startRun(net);
		const slow = startRun(net);
		let played = 0;
		while (quick.round < 1000) {
			played++;
			if (!playRound(net, quick)) passOver(net, quick, Math.min(quietRounds(net, quick), 1000 - quick.round));
			while (slow.round < quick.round) playRound(net, slow);
			expect([...quick.have, ...quick.clock, ...quick.today]).toEqual([...slow.have, ...slow.clock, ...slow.today]);
		}
		expect(played).toBeLessThan(50);
	});
});

describe('maps people write', () => {
	/** Plays the whole map. */
	const run = (text: string, choices: FlowChoices = {}) => {
		const { doc, mistakes } = readFlowText(text);
		expect(mistakes).toEqual([]);
		const net = readyToRun(doc, choices);
		const state = startRun(net);
		while (state.round < net.rounds) if (!playRound(net, state)) passOver(net, state, Math.min(quietRounds(net, state), net.rounds - state.round));
		return { net, state, count: (id: string) => countOf(net, state, net.index.get(id)!), got: (id: string) => state.got[net.index.get(id)!] };
	};
	test('a source counts what it gave, and a rule can go by that', () => {
		const inn = 'round: 1 h\nlength: 2 days\nsource Guests: 1 every 1 h\nGuests -> Inn';
		expect(run(inn).count('Guests')).toBe(48);
		expect(run(`${inn}\nrule Enough: when Guests gets 5 a day, stop Guests`).count('Inn')).toBe(10);
		expect(run(`${inn}\nrule Enough: when Guests has 5, stop Guests`).count('Inn')).toBe(5);
	});
	test('a rule can go by a chance and by a choice', () => {
		expect(run('length: 50 rounds\nRain -> Lands?\nLands? -> Field: 50%\nrule R: when Lands? has 5, stop Rain').count('Lands?')).toBeLessThanOrEqual(6);
		expect(run('length: 50 rounds\nRain -> Tank\nTank -> Next?\nNext? -> Hat: 5\nrule R: when Next? has 10, stop Rain').count('Hat')).toBe(2);
	});
	test('a step can pay for something that costs less, as much or more than it makes', () => {
		for (const makes of [3, 5, 10, 12, 25]) {
			const { count } = run(`length: 400 rounds\nOre -> Mill\nstep Mill\nMill -> Next?: ${makes} coins\nNext? -> Hat: 10 coins`);
			// All it makes becomes hats, and it is never stuck for long.
			const hats = Math.floor((count('Mill') * makes) / 10);
			expect({ makes, few: hats - count('Hat') > 2 }).toEqual({ makes, few: false });
			expect(count('Hat')).toBeLessThanOrEqual(hats);
			expect(count('Mill')).toBeGreaterThan(100);
		}
	});
	test('a step can feed a step whose price goes up', () => {
		const { count } = run('length: 300 rounds\nOre -> Mill\nstep Mill\nstep Press\nMill -> Press: 4 planks, first 3, then +5\nPress -> Table');
		// 3, 4, 9, 14 ... of what the mill makes, four at a time.
		expect(count('Table')).toBeGreaterThan(15);
	});
	test('a step takes between its two times', () => {
		const { count } = run('length: 40000 rounds\nstore Dough: start 1000000\nstep Oven: takes 2-6 rounds\nDough -> Oven\nOven -> Bread');
		expect(Math.abs(count('Bread') - 10_000)).toBeLessThan(200);
	});
	test('once a day, nine to five, comes every day', () => {
		const { count } = run('round: 1 h\nlength: 30 days\nsource Van: 1 every 1 day, between 9:00 and 17:00\nVan -> Shop');
		expect(count('Shop')).toBeGreaterThanOrEqual(29);
		expect(count('Shop')).toBeLessThanOrEqual(30);
	});
	test('a rule can stop, slow and open a goal and an exit', () => {
		for (const kind of ['goal', 'exit']) {
			const map = (rule: string) => run(`length: 100 rounds\nRain -> Pond\nPond -> Sea\n${kind} Sea\nstore Pond\n${rule}`).count('Sea');
			expect(map('rule R: when Sea has 10, stop Sea')).toBe(10);
			expect(map('rule R: when Pond over 1000, open Sea')).toBe(0);
			const slowed = map('rule R: when Pond under 1000, slow Sea to 25%');
			expect(slowed).toBeGreaterThan(20);
			expect(slowed).toBeLessThan(100);
		}
	});
	test('three times one in three loses nothing', () => {
		const { count, got } = run('length: 20 rounds\nsource Rain: 1000\nRain -> Lands?: 1000\nLands? -> A: 1 in 3\nLands? -> B: 1 in 3\nLands? -> C: 1 in 3');
		expect(got('Lands?')).toBeGreaterThan(15_000);
		expect(got('Lands?') - count('A') - count('B') - count('C')).toBeLessThanOrEqual(1000);
	});
	test('out of a source without a number goes all that it gives', () => {
		expect(run('length: 60 rounds\nsource Rain: 2 every 3 rounds\nRain -> Barrel').count('Barrel')).toBe(40);
		expect(run('round: 1 h\nlength: 10 days\nsource Guests: 12 a day\nGuests -> Shop').count('Shop')).toBe(120);
		expect(run('length: 10 rounds\nsource Rain: 6\nRain -> A\nRain -> B').count('A')).toBe(30);
		expect(run('length: 10 rounds\nsource Rain: 6\nRain -> A: 1').count('A')).toBe(10);
		// Also when a reader turns it up.
		expect(run('length: 10 rounds\nsource Rain: 1\nRain -> A', { edits: { 'Rain.gives': 5 } }).count('A')).toBe(50);
		// A step still takes no more than it needs.
		expect(run('length: 10 rounds\nsource Rain: 6\nstep Mill\nRain -> Mill -> Flour').count('Flour')).toBe(9);
	});
	test('a source that feeds two choices, or a choice and a store, gives nothing twice', () => {
		const pay = run('length: 100 rounds\nsource Pay: 10 every 10 rounds\nPay -> Food?\nPay -> Fun?\nFood? -> Bread: 5\nFun? -> Games: 5');
		// Ten times ten came in, half for each, and five buy one. The last ten came in the last round.
		expect([pay.count('Pay'), pay.count('Bread'), pay.count('Games')]).toEqual([100, 9, 9]);
		const work = run('length: 10 rounds\nsource Work: 5\nstore Purse\nWork -> Purse\nWork -> Next?\nNext? -> Hat: 4');
		expect(work.count('Work')).toBeLessThanOrEqual(50);
	});
	test('"gets less than 5 a day" is on until the fifth one came', () => {
		const { count } = run('round: 1 h\nlength: 3 days\nsource Work: 1 every 1 h\nsource Fair: 1 every 1 h\nWork -> Coins\nFair -> Seen\nrule Poor: when Coins gets less than 5 a day, open Fair');
		expect(count('Seen')).toBe(15);
		expect(run('round: 1 h\nlength: 3 days\nWork -> Coins\nrule Rich: when Coins gets over 5 a day, stop Work').count('Coins')).toBe(18);
	});
	test('"gets 3 a round" looks at the round before', () => {
		expect(run('length: 40 rounds\nsource Tap: 5\nTap -> Pot\nrule Full: when Pot gets 3 a round, stop Tap').count('Pot')).toBe(100);
	});
	test('a chance can give ten for one that wins', () => {
		const { count, got } = run('length: 600 rounds\nDice -> Lucky?\nLucky? -> Gems: 1 in 6, 10 gems\nLucky? -> Nothing');
		expect(count('Gems') % 10).toBe(0);
		expect(Math.abs(count('Gems') - 1000)).toBeLessThan(250);
		expect(count('Gems') / 10 + count('Nothing')).toBe(got('Lucky?') - 1);
	});
	test('two steps before one shelf never stand still for good, whichever line comes first', () => {
		const lines = ['Kitchen -> Shelf: 5 cake', 'Bakery -> Shelf: 5 bread'];
		for (const order of [lines, [...lines].reverse()]) {
			const { count } = run(`length: 60 rounds\nstore Flour: start 10\nstore Shelf: limit 10, start 5\nstore Bin: limit 3, start 3\nstep Kitchen\nstep Bakery\nFlour -> Kitchen\nFlour -> Bakery\n${order.join('\n')}\nBakery -> Bin: 1 crumbs`);
			expect([count('Shelf'), count('Kitchen')]).toEqual([10, 1]);
		}
	});
	test('two steps that are stuck for good do not make every round count', () => {
		const tape = recordRun(readFlowText('round: 10 s\nlength: 28 days\nsource Farm: 1 every 1 h\nstore Flour: start 100\nstore Shelf: limit 10, start 5\nstore Bin: limit 3, start 3\nstep Kitchen\nstep Bakery\nFarm -> Barn\nFlour -> Kitchen\nFlour -> Bakery\nKitchen -> Shelf: 5\nBakery -> Shelf: 5\nKitchen -> Bin: 1\nBakery -> Bin: 1').doc);
		expect([tape.cut, tape.rounds]).toEqual([false, 241_920]);
	});
	test('a busy map without a mistake runs to its end', () => {
		// Seven sources into one store, and a step that often waits with one of its two things.
		const chores = ['Dishes: 1 every 8 h', 'Dog walk: 1 every 6 h', 'Homework: 1 every 1 day', 'Trash: 1 every 3 days', 'Cooking: 1 every 2 days', 'Laundry: 1 every 2 days', 'Reading: 1 every 4 h'];
		const { doc, mistakes } = readFlowText(`round: 1 min\nlength: 3 months\n${chores.map((one) => `source ${one}\n${one.split(':')[0]} -> Stars`).join('\n')}\nstore Tickets: start 200\nstep Swap: takes 5 min\nStars -> Swap: 3 stars\nTickets -> Swap: 1 ticket\nSwap -> Cinema`);
		const tape = recordRun(doc);
		expect([mistakes, tape.cut, tape.rounds]).toEqual([[], false, 129_600]);
		// Most of its rounds are passed over: only then is there time for enough runs behind the averages.
		const net = readyToRun(doc);
		const state = startRun(net);
		let played = 0;
		while (state.round < net.rounds) {
			played++;
			if (playRound(net, state)) continue;
			const quiet = Math.min(quietRounds(net, state), net.rounds - state.round);
			if (quiet > 0) passOver(net, state, quiet);
		}
		expect(played).toBeLessThan(4000);
	});
	test('nor does one store before many full tables, or a purse nobody can empty', () => {
		const tables = Array.from({ length: 9 }, (_, i) => `step Table ${i}: takes 3-5 h\nCounter -> Table ${i}: 1 plate\nTable ${i} -> Guests`).join('\n');
		const jars = Array.from({ length: 11 }, (_, i) => `store Jar ${i}: limit 1, start 1\nPurse -> Jar ${i}`).join('\n');
		for (const lines of [`source Kitchen: 2 every 30 min\nstore Counter: limit 4\nKitchen -> Counter\n${tables}`, `store Purse: start 1\nsource Guest: 1 every 20 days\nGuest -> Seen\n${jars}`]) {
			const { doc, mistakes } = readFlowText(`round: 1 min\nlength: 30 days\n${lines}`);
			const tape = recordRun(doc);
			expect([mistakes, tape.cut, tape.rounds]).toEqual([[], false, 43_200]);
		}
	});
	test('a third of the speed comes to the same round by round and all at once', () => {
		for (const share of ['1 in 3', '2 in 3', '1 in 6', '1 in 7', '33.3%', '0.1%', '12.5%']) {
			const net = readyToRun(readFlowText(`length: 900 rounds\nstore Full: start 5\nsource Rain: 1 every 5 rounds\nRain -> Barrel\nstep Mill: takes 6 rounds\nstore Corn: start 500\nCorn -> Mill -> Flour\nrule R: when Full over 1, slow Rain, Mill to ${share}`).doc);
			const [quick, slow] = [startRun(net), startRun(net)];
			while (quick.round < net.rounds) {
				if (!playRound(net, quick)) {
					const quiet = Math.min(quietRounds(net, quick), net.rounds - quick.round);
					if (quiet > 0) passOver(net, quick, quiet);
				}
				while (slow.round < quick.round) playRound(net, slow);
				expect({ share, round: quick.round, have: [...quick.have], clock: [...quick.clock], job: [...quick.job] }).toEqual({ share, round: slow.round, have: [...slow.have], clock: [...slow.clock], job: [...slow.job] });
			}
		}
	});
	test('"gets 12" without a day is how many are in it', () => {
		expect(run('length: 100 rounds\nsource Rain\nstore Barrel\nRain -> Barrel\nrule Full: when Barrel gets 12, stop Rain').count('Barrel')).toBe(12);
	});
});

test('a chance never gives away more than it got', () => {
	const doc = map([{ id: 'rain', kind: 'source', gives: 1000 }, { id: 'lands', kind: 'chance' }, { id: 'field', kind: 'goal' }, { id: 'river', kind: 'goal' }], [{ from: 'rain', to: 'lands', amount: 1000 }, { from: 'lands', to: 'field', share: 80 }, { from: 'lands', to: 'river', share: 40 }]);
	const run = play(doc, 11);
	expect(has(run, 'field') + has(run, 'river')).toBe(10_000);
	expect(Math.abs(has(run, 'river') - 2000)).toBeLessThan(200);
});

test('a copied state goes its own way', () => {
	const net = readyToRun(newMap(5));
	const a = startRun(net);
	for (let i = 0; i < 50; i++) playRound(net, a);
	const b = copyState(a);
	for (let i = 0; i < 50; i++) playRound(net, a);
	expect(b.round).toBe(50);
	for (let i = 0; i < 50; i++) playRound(net, b);
	expect([...b.have]).toEqual([...a.have]);
});
