import { describe, expect, test } from 'bun:test';
import { get } from 'svelte/store';
import { createFlowPlayer, FLOW_AGAIN_MS, FLOW_ROUND_MS, FLOW_SILENCE_MS, FLOW_TRAVEL_MS, readFlowRun, type FlowPlayer, type FlowRunMessage } from './flowPlayer';
import { readFlowMap } from './flowMap';
import { buildStarter } from './flowParts';

const elements = buildStarter('cards', 0, 0, 1, (k) => k, (k) => k);
const map = readFlowMap(elements);

/** People on one board, with one clock that only moves when it is told to. */
function table(names: string[], options: { still?: boolean; clocks?: Record<string, number> } = {}) {
	let time = 0;
	const timers: { at: number; run: () => void }[] = [];
	const players = {} as Record<string, FlowPlayer>;
	const sent: FlowRunMessage[] = [];
	const away = new Set<string>();
	const join = (name: string) => {
		players[name] = createFlowPlayer({
			map: () => map,
			id: name,
			still: () => !!options.still,
			now: () => time,
			wallClock: () => 1_000_000 + time + (options.clocks?.[name] ?? 0),
			later: (run, ms) => { const timer = { at: time + ms, run }; timers.push(timer); return timer; },
			cancel: (timer) => { const i = timers.indexOf(timer as (typeof timers)[number]); if (i >= 0) timers.splice(i, 1); },
			send: (message) => {
				sent.push(message);
				if (away.has(name)) return;
				const wire = { ...JSON.parse(JSON.stringify(message)), by: name.toUpperCase() };
				for (const [other, player] of Object.entries(players)) if (other !== name && !away.has(other)) player.receive(wire);
			}
		});
	};
	names.forEach(join);
	const wait = (ms: number) => {
		const until = time + ms;
		for (;;) {
			timers.sort((a, b) => a.at - b.at);
			if (!timers.length || timers[0].at > until) break;
			const next = timers.shift()!;
			time = next.at;
			next.run();
		}
		time = until;
	};
	const see = (name: string) => get(players[name]);
	return { players, sent, away, join, wait, see };
}

describe('playing a flow map together', () => {
	test('everybody sees the same rounds, and only one app works them out', () => {
		const t = table(['ada', 'bo', 'cy']);
		t.players.ada.play();
		t.wait(FLOW_ROUND_MS * 4 + FLOW_TRAVEL_MS);
		expect(t.see('ada').shown!.round).toBe(5);
		for (const name of ['bo', 'cy']) {
			expect([...t.see(name).shown!.have]).toEqual([...t.see('ada').shown!.have]);
			expect(t.see(name)).toMatchObject({ playing: true, by: 'ADA' });
		}
		expect(t.see('ada').by).toBe('');
		expect(new Set(t.sent.map((m) => m.id))).toEqual(new Set(['ada']));
	});

	test('numbers change when the dots have landed', () => {
		const t = table(['ada']);
		t.players.ada.once();
		expect(t.see('ada').flight!.moved.size).toBe(1);
		expect(t.see('ada').shown!.round).toBe(0);
		t.wait(FLOW_TRAVEL_MS);
		expect(t.see('ada').flight).toBe(null);
		expect(t.see('ada').shown!.round).toBe(1);
		t.players.ada.once();
		t.players.ada.once();
		expect(t.see('ada').shown!.round).toBe(2);
	});

	test('without movement the numbers change at once', () => {
		const t = table(['ada'], { still: true });
		t.players.ada.once();
		expect(t.see('ada')).toMatchObject({ flight: null, playing: false });
		expect(t.see('ada').shown!.round).toBe(1);
	});

	test('whoever pressed last has it', () => {
		const t = table(['ada', 'bo']);
		t.players.ada.play();
		t.wait(FLOW_ROUND_MS);
		t.players.bo.pause();
		const stood = t.see('bo').shown!.round;
		t.wait(FLOW_ROUND_MS * 3);
		expect(t.see('ada')).toMatchObject({ playing: false, by: 'BO' });
		expect(t.see('ada').shown!.round).toBe(t.see('bo').shown!.round);
		t.players.ada.play();
		t.wait(FLOW_ROUND_MS);
		expect(t.see('bo').shown!.round).toBeGreaterThan(stood);
		t.players.bo.reset();
		t.wait(FLOW_ROUND_MS * 2);
		expect(t.see('ada')).toMatchObject({ shown: null, playing: false, by: '' });
	});

	test('two who press while they cannot hear each other end up in one run', () => {
		const t = table(['ada', 'bo']);
		t.away.add('ada');
		t.players.ada.play();
		t.players.bo.play();
		t.away.delete('ada');
		t.wait(FLOW_ROUND_MS * 3 + FLOW_TRAVEL_MS);
		expect(t.see('ada').by).toBe('BO');
		expect(t.see('bo').by).toBe('');
		expect([...t.see('ada').shown!.have]).toEqual([...t.see('bo').shown!.have]);
	});

	test('it stands still when whoever ran it is gone, and another can go on', () => {
		const t = table(['ada', 'bo'], { clocks: { ada: 3_600_000 } });
		t.players.ada.play();
		t.wait(FLOW_ROUND_MS * 2);
		t.away.add('ada');
		t.wait(FLOW_SILENCE_MS + 1);
		expect(t.see('bo').playing).toBe(false);
		const round = t.see('bo').shown!.round;
		t.players.bo.play();
		t.wait(FLOW_TRAVEL_MS);
		expect(t.see('bo').shown!.round).toBe(round + 1);
	});

	test('leaving pauses it for the others', () => {
		const t = table(['ada', 'bo']);
		t.players.ada.play();
		t.wait(FLOW_ROUND_MS);
		t.players.ada.destroy();
		t.wait(FLOW_TRAVEL_MS);
		expect(t.see('bo').playing).toBe(false);
		expect(t.see('bo').shown!.round).toBeGreaterThan(0);
	});

	test('somebody who comes later gets the paused run, without dots flying in', () => {
		const t = table(['ada']);
		t.players.ada.play();
		t.wait(FLOW_ROUND_MS * 3);
		t.players.ada.pause();
		t.join('bo');
		expect(t.see('bo').shown).toBe(null);
		t.wait(FLOW_AGAIN_MS);
		expect(t.see('bo')).toMatchObject({ flight: null, playing: false, by: 'ADA' });
		expect(t.see('bo').shown!.round).toBe(4);
		t.wait(3_600_000);
		const told = t.sent.length;
		t.wait(3_600_000);
		expect(t.sent.length).toBe(told);
	});

	test('nonsense from others is ignored', () => {
		const good = { op: 'flow:run', turn: 5, id: 'x', run: { round: 1, playing: true, have: [['a', 1]], held: [], grew: [], moved: [] } };
		expect(readFlowRun(good)).toMatchObject({ playing: true, by: '' });
		for (const bad of [null, {}, { ...good, turn: 'x' }, { ...good, turn: Infinity }, { ...good, turn: Number.MAX_SAFE_INTEGER }, { ...good, id: '' }, { ...good, run: undefined }, { ...good, run: { ...good.run, have: [['a', -1]] } }, { ...good, run: { ...good.run, moved: [['a', 1.5]] } }, { ...good, run: { ...good.run, held: 'x' } }, { ...good, run: { ...good.run, round: null } }]) {
			expect(readFlowRun(bad)).toBe(null);
		}
	});
});
