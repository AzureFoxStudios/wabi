import { describe, expect, test } from 'bun:test';
import { distToFlowCurve, flowCurveOf, leadsNowhere, placeFlowLinks, readFlowMap } from './flowMap';
import { pilingUp, shareOut, startFlow, step, type FlowState } from './flowSim';
import type { BoardElement, FlowLinkElement, FlowNodeElement, FlowRole } from './elementTypes';

const base = {
	x: 0, y: 0, width: 168, height: 76, rotation: 0, zIndex: 0, layerId: 'l', opacity: 1, strokeColor: '#111111',
	strokeWidth: 2, fillColor: 'transparent', createdBy: 'a', updatedAt: 0, locked: false
};
const part = (id: string, role: FlowRole, more: Partial<FlowNodeElement> = {}): FlowNodeElement => ({ ...base, id, type: 'flow-node', role, label: id, ...more });
const link = (id: string, fromId: string, toId: string, amount: number, more: Partial<FlowLinkElement> = {}): FlowLinkElement => ({ ...base, width: 0, height: 0, id, type: 'flow-link', fromId, toId, amount, ...more });

function run(elements: BoardElement[], rounds: number, from?: FlowState): FlowState {
	const map = readFlowMap(elements);
	let state = from ?? startFlow(map);
	for (let i = 0; i < rounds; i++) state = step(map, state);
	return state;
}
const plain = (state: FlowState) => ({ round: state.round, have: [...state.have], held: [...state.held], grew: [...state.grew], moved: [...state.moved] });

const cards = (out: number): BoardElement[] => [
	part('ideas', 'source', { rate: 3 }), part('todo', 'store'), part('doing', 'store'), part('done', 'goal'),
	link('1', 'ideas', 'todo', 3), link('2', 'todo', 'doing', 3), link('3', 'doing', 'done', out)
];

describe('flow map rounds', () => {
	test('nothing jumps two parts in one round', () => {
		const one = run(cards(3), 1);
		expect([...one.have]).toEqual([['todo', 3], ['doing', 0], ['done', 0]]);
		expect([...run(cards(3), 3).have]).toEqual([['todo', 3], ['doing', 3], ['done', 3]]);
	});

	test('the card flow piles up in progress, and one changed number clears it', () => {
		expect([...pilingUp(run(cards(2), 10))]).toEqual([]);
		const jammed = run(cards(2), 11);
		expect([...pilingUp(jammed)]).toEqual(['doing']);
		expect([...pilingUp(run(cards(3), 1, jammed))]).toEqual([]);
	});

	test('a step turns three wood into one bench', () => {
		const map = [part('wood', 'store', { start: 7 }), part('saw', 'step'), part('bench', 'goal'), link('a', 'wood', 'saw', 3), link('b', 'saw', 'bench', 1)];
		expect(run(map, 1).held.get('a')).toBe(3);
		const end = run(map, 9);
		expect(end.have.get('bench')).toBe(2);
		expect(end.have.get('wood')).toBe(0);
		expect(end.held.get('a')).toBe(1);
	});

	test('a step waits for every input and does not hoard', () => {
		const map = [part('wood', 'source', { rate: 5 }), part('nails', 'store'), part('saw', 'step'), part('bench', 'goal'), link('a', 'wood', 'saw', 3), link('b', 'nails', 'saw', 1), link('c', 'saw', 'bench', 1)];
		const end = run(map, 6);
		expect(end.held.get('a')).toBe(3);
		expect(end.have.get('bench')).toBe(0);
	});

	test('a step without room for all it makes does not work', () => {
		const map = [part('wood', 'source', { rate: 9 }), part('saw', 'step'), part('shelf', 'store', { limit: 5 }), part('dust', 'exit'), link('a', 'wood', 'saw', 1), link('b', 'saw', 'shelf', 2), link('c', 'saw', 'dust', 1)];
		const end = run(map, 20);
		expect(end.have.get('shelf')).toBe(4);
		expect(end.have.get('dust')).toBe(2);
		expect(end.held.get('a')).toBe(1);
	});

	test('steps with nothing in, or nowhere to put it, do nothing', () => {
		const map = [part('magic', 'step'), part('goal', 'goal'), part('src', 'source', { rate: 2 }), part('stuck', 'step'), link('a', 'magic', 'goal', 5), link('b', 'src', 'stuck', 2)];
		const end = run(map, 5);
		expect(end.have.get('goal')).toBe(0);
		expect(end.held.get('b')).toBe(2);
	});

	test('too little for every link is shared evenly and the odd one takes turns', () => {
		const map = [part('src', 'source', { rate: 1 }), part('a', 'goal'), part('b', 'goal'), link('1', 'src', 'a', 1), link('2', 'src', 'b', 1)];
		const end = run(map, 10);
		expect([...end.have]).toEqual([['a', 5], ['b', 5]]);
		expect(shareOut(7, [10, 1, 10], 0)).toEqual([3, 1, 3]);
		expect(shareOut(8, [10, 1, 10], 0)).toEqual([4, 1, 3]);
		expect(shareOut(8, [10, 1, 10], 1)).toEqual([3, 1, 4]);
		expect(shareOut(5, [0, 0], 3)).toEqual([0, 0]);
	});

	test('a full store stops what comes in, and keeps moving when things leave', () => {
		const map = [part('src', 'source', { rate: 5 }), part('box', 'store', { limit: 4, start: 4 }), part('out', 'exit'), link('1', 'src', 'box', 5), link('2', 'box', 'out', 2)];
		const end = run(map, 3);
		expect(end.have.get('box')).toBe(4);
		expect(end.have.get('out')).toBe(6);
		expect(end.moved.get('1')).toBe(2);
	});

	test('a loop of full stores turns', () => {
		const map = [part('a', 'store', { start: 2, limit: 2 }), part('b', 'store', { start: 2, limit: 2 }), link('1', 'a', 'b', 1), link('2', 'b', 'a', 1)];
		const end = run(map, 4);
		expect([...end.have]).toEqual([['a', 2], ['b', 2]]);
		expect([...end.moved]).toEqual([['1', 1], ['2', 1]]);
	});

	test('lopsided loops with huge amounts still finish', () => {
		const map = [part('a', 'store', { start: 1e6, limit: 1e6 }), part('b', 'store', { start: 1e6, limit: 1e6 }), part('c', 'store', { start: 999, limit: 1000 }),
			link('1', 'a', 'b', 1e6), link('2', 'b', 'a', 1e6 - 1), link('3', 'b', 'c', 7), link('4', 'c', 'a', 3)];
		const end = run(map, 30);
		expect([...end.have.values()].reduce((x, y) => x + y)).toBe(2_000_999);
	});

	test('broken links and nonsense numbers are ignored', () => {
		const map = [part('src', 'source', { rate: Number.NaN }), part('goal', 'goal'), link('ok', 'src', 'goal', 1),
			link('gone', 'src', 'deleted', 1), link('back', 'goal', 'src', 1), link('self', 'src', 'src', 1), link('zero', 'src', 'goal', 0),
			link('minus', 'src', 'goal', -4), link('text', 'src', 'goal', '9' as unknown as number)];
		expect(readFlowMap(map).links.map((l) => [l.id, l.amount])).toEqual([['ok', 1], ['text', 1]]);
		expect(run(map, 2).have.get('goal')).toBe(2);
	});

	test('a map can change while it runs', () => {
		const state = run(cards(2), 5);
		const without = cards(2).filter((el) => el.id !== 'doing');
		const next = run([...without, part('new', 'store', { start: 4 }), link('9', 'new', 'done', 1)], 1, state);
		expect(next.have.has('doing')).toBe(false);
		expect(next.have.get('new')).toBe(3);
	});

	test('a round never touches the state it was given', () => {
		const map = readFlowMap(cards(2));
		const state = step(map, step(map, startFlow(map)));
		const before = JSON.stringify(plain(state));
		step(map, state);
		expect(JSON.stringify(plain(state))).toBe(before);
	});

	test('random maps: same answer twice, order of elements does not matter, nothing is lost and no limit is broken', () => {
		let seed = 7;
		const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return (seed >> 8) % n; };
		for (let round = 0; round < 300; round++) {
			const roles: FlowRole[] = ['source', 'store', 'store', 'step', 'exit', 'goal'];
			const parts = Array.from({ length: 3 + rnd(7) }, (_, i) => {
				const limit = rnd(2) ? 1 + rnd(9) : undefined;
				return part(`p${i}`, roles[rnd(6)], { rate: rnd(6), start: rnd(9), limit });
			});
			const links = Array.from({ length: rnd(16) }, (_, i) => link(`l${i}`, `p${rnd(parts.length)}`, `p${rnd(parts.length)}`, rnd(5)));
			const map = readFlowMap([...parts, ...links]);
			let state = startFlow(map);
			let mirror = startFlow(map);
			const reversed = readFlowMap([...parts, ...[...links].reverse()]);
			for (let i = 0; i < 25; i++) {
				const next = step(map, state);
				mirror = step(reversed, mirror);
				expect(plain(mirror)).toEqual(plain(next));
				for (const p of map.parts.values()) {
					const sum = (ls: { id: string }[] = []) => ls.reduce((n, l) => n + (next.moved.get(l.id) ?? 0), 0);
					const into = sum(map.ins.get(p.id));
					const out = sum(map.outs.get(p.id));
					if (p.role === 'source') expect(out).toBeLessThanOrEqual(p.rate);
					if (p.role === 'store') {
						expect(out).toBeLessThanOrEqual(state.have.get(p.id)!);
						expect(next.have.get(p.id)!).toBe(state.have.get(p.id)! + into - out);
						expect(next.have.get(p.id)!).toBeLessThanOrEqual(p.limit);
					}
					if (p.role === 'step') {
						const outs = map.outs.get(p.id) ?? [];
						const fired = out > 0;
						for (const l of outs) expect(next.moved.get(l.id) ?? 0).toBe(fired ? l.amount : 0);
						for (const l of map.ins.get(p.id) ?? []) {
							const held = next.held.get(l.id) ?? 0;
							expect(held).toBe((state.held.get(l.id) ?? 0) + (next.moved.get(l.id) ?? 0) - (fired ? l.amount : 0));
							expect(held).toBeLessThanOrEqual(l.amount);
						}
					}
				}
				for (const l of map.links) expect(next.moved.get(l.id) ?? 0).toBeLessThanOrEqual(l.amount);
				state = next;
			}
		}
	});
});

describe('leads nowhere', () => {
	test('only parts without a way to a goal or an exit', () => {
		const map = [...cards(1), part('stones', 'store'), link('8', 'ideas', 'stones', 1), part('x', 'store'), part('y', 'store'), link('6', 'x', 'y', 1), link('7', 'y', 'x', 1)];
		expect([...leadsNowhere(readFlowMap(map))].sort()).toEqual(['stones', 'x', 'y']);
	});
	test('loops that do get out are fine', () => {
		const map = [part('a', 'store'), part('b', 'store'), part('out', 'exit'), link('1', 'a', 'b', 1), link('2', 'b', 'a', 1), link('3', 'b', 'out', 1)];
		expect(leadsNowhere(readFlowMap(map)).size).toBe(0);
	});
});

describe('where links are drawn', () => {
	test('a link follows its parts and is not stored', () => {
		const a = part('a', 'store');
		const l = link('l', 'a', 'b', 2);
		const near = [a, part('b', 'goal', { x: 400 }), l];
		const curve = flowCurveOf(placeFlowLinks(near)[2])!;
		// From the edge of one sign to the edge of the other, between their middles.
		expect(curve.y1).toBe(curve.y2);
		expect(curve.x1).toBeGreaterThan(a.x + a.width / 2 + 20);
		expect(curve.x2).toBeLessThan(400 + a.width / 2 - 20);
		const far = flowCurveOf(placeFlowLinks([a, part('b', 'goal', { x: 400, y: 900 }), l])[2])!;
		expect(far.y2).toBeGreaterThan(800);
		expect('curve' in l).toBe(false);
	});
	test('links between the same two parts do not lie on top of each other', () => {
		const list = placeFlowLinks([part('a', 'store'), part('b', 'store', { x: 500 }), link('1', 'a', 'b', 1), link('2', 'b', 'a', 1), link('3', 'a', 'b', 1)]);
		const mids = list.slice(2).map((el) => flowCurveOf(el)!).map((c) => (c.y1 + 2 * c.cy + c.y2) / 4);
		mids.sort((x, y) => x - y);
		expect(mids[1] - mids[0]).toBeGreaterThan(20);
		expect(mids[2] - mids[1]).toBeGreaterThan(20);
	});
	test('a link without its part is left out, a laid out one stays laid out', () => {
		expect(placeFlowLinks([part('a', 'store'), link('l', 'a', 'gone', 1)]).map((el) => el.id)).toEqual(['a']);
		const once = placeFlowLinks([part('a', 'store'), part('b', 'store', { x: 500 }), link('l', 'a', 'b', 1)]);
		expect(placeFlowLinks([...once])).toEqual(once);
		expect(placeFlowLinks([once[2]])).toEqual([once[2]]);
	});
	test('parts on top of each other do not break it', () => {
		const c = flowCurveOf(placeFlowLinks([part('a', 'store'), part('b', 'store'), link('l', 'a', 'b', 1)])[2])!;
		expect(Object.values(c).every(Number.isFinite)).toBe(true);
		expect(Number.isFinite(distToFlowCurve(c, 0, 0))).toBe(true);
	});
	test('boards without links come back as they are', () => {
		const list = [part('a', 'store')];
		expect(placeFlowLinks(list)).toBe(list);
	});
});
