import { describe, expect, test } from 'bun:test';
import { copyState, passOver, playRound, quietRounds, readyToRun, startRun } from './engine';
import { FLOW_EXAMPLES } from './examples';
import { RANGE_POINTS, countUp } from './stats';
import { countAt, dayLines, frameAt, marksOf, recordRun, roundAt, secondsAt, type FlowTape } from './tape';
import { readFlowText } from './text';
import { FLOW_LIMITS } from './types';

const docOf = (key: string) => readFlowText(FLOW_EXAMPLES.find((one) => one.key === key)!.text).doc;

/** In every frame, what each store has more or less than before is what came in and went out in that frame. */
function balance(tape: FlowTape): number {
	const { net } = tape;
	let looked = 0;
	const change = new Float64Array(net.parts.length);
	for (let f = 1; f < tape.frames; f++) {
		change.fill(0);
		for (let e = tape.from[f]; e < tape.from[f + 1]; e++) {
			const l = tape.what[e];
			if (l < 0) continue;
			change[net.from[l]] -= tape.many[e];
			change[net.to[l]] += tape.many[e];
		}
		net.parts.forEach((part, i) => {
			if (part.kind !== 'store' || net.kinds[i]) return;
			looked++;
			if (countAt(tape, f, i) - countAt(tape, f - 1, i) !== change[i]) throw new Error(`${part.name} in frame ${f}: ${countAt(tape, f - 1, i)} to ${countAt(tape, f, i)}, but ${change[i]} moved`);
		});
	}
	return looked;
}

describe('the tape', () => {
	test('says for every frame what led to it', () => {
		for (const { key } of FLOW_EXAMPLES) {
			const tape = recordRun(docOf(key), {});
			expect(tape.from[1]).toBe(0);
			expect(tape.from[tape.frames]).toBe(tape.what.length);
			expect(balance(tape)).toBeGreaterThan(50);
		}
	});
	test('still does when it had to put frames together', () => {
		const doc = readFlowText(`length: 30000 rounds\n${Array.from({ length: 3 }, (_, i) => `source S${i}: 1-3 x\nstore T${i}: limit ${7 + i}\nS${i} -> T${i}: 3\nT${i} -> T${(i + 1) % 3}: 2\nT${i} -> Out: 1`).join('\n').replaceAll('1-3 x', '2')}`).doc;
		const tape = recordRun(doc, {});
		expect(tape.cut).toBe(false);
		expect(tape.frames).toBeLessThan(24_000);
		expect(tape.at[2] - tape.at[1]).toBe(2);
		expect(tape.at[tape.frames - 1]).toBe(tape.rounds);
		balance(tape);
	});
	test('the table of days counts everything, from the first thing on', () => {
		const doc = readFlowText('length: 4 rounds\nstore A: start 10\nA -> B: 5\nB: store\nchart: B').doc;
		expect(dayLines(recordRun(doc, {}), 'B', []).slice(0, 2).map(({ got, gone, left }) => [got, gone, left])).toEqual([[5, 0, 5], [5, 0, 10]]);
	});
	test('has at every moment what the engine has', () => {
		for (const { key } of FLOW_EXAMPLES) {
			const doc = docOf(key);
			const tape = recordRun(doc, {});
			const net = readyToRun(doc, {});
			const state = startRun(net);
			const stores = net.parts.flatMap((part, i) => (part.kind === 'store' || part.kind === 'goal' || part.kind === 'exit' ? [i] : []));
			while (state.round < net.rounds) {
				playRound(net, state);
				for (const i of stores) if (countAt(tape, frameAt(tape, state.round), i) !== state.have[i]) throw new Error(`${key}: ${net.parts[i].name} after round ${state.round}`);
			}
			expect(tape.rounds).toBe(net.rounds);
		}
	});
	test('is the same for everybody, and another seed is another run', () => {
		const doc = docOf('stall');
		expect([...recordRun(doc, {}).table]).toEqual([...recordRun(doc, {}).table]);
		expect([...recordRun(doc, { seed: 99 }).table]).not.toEqual([...recordRun(doc, {}).table]);
	});
	test('watching goes forward and back again', () => {
		for (const { key } of FLOW_EXAMPLES) {
			const { pace, rounds } = recordRun(docOf(key), {});
			let last = -1;
			for (let round = 0; round <= rounds; round += rounds / 200) {
				const seconds = secondsAt(pace, round);
				expect(seconds).toBeGreaterThanOrEqual(last);
				expect(Math.abs(roundAt(pace, seconds) - round)).toBeLessThan(rounds / 1000 + 0.01);
				last = seconds;
			}
		}
	});
	test('a purchase on the line stands where it was made', () => {
		const doc = docOf('stall');
		const tape = recordRun(doc, {});
		const ids = doc.chart!.marks;
		const marks = marksOf(tape, ids);
		expect(marks.length).toBeGreaterThan(3);
		for (const mark of marks) {
			const i = tape.net.index.get(mark.part)!;
			expect(countAt(tape, mark.frame, i)).toBeGreaterThan(countAt(tape, mark.frame - 1, i));
		}
	});
});

describe('the line and the table', () => {
	const tapeOf = (text: string) => {
		const { doc, mistakes } = readFlowText(text);
		expect(mistakes).toEqual([]);
		return { doc, tape: recordRun(doc, {}) };
	};
	const statsOf = (doc: Parameters<typeof countUp>[0]) => {
		const work = countUp(doc, {});
		while (work.more(50));
		return work.stats();
	};
	const oven = 'length: 96 rounds\nstore Dough: start 1000\nstep Oven: takes 3 rounds\nDough -> Oven\nOven -> Bread: 2 loaves\nnumber baked: Oven at the end\nnumber a round: Oven per round\nchart: Oven, Dough';
	test('a step is how often it worked, in the number, the line and the range', () => {
		const { doc, tape } = tapeOf(oven);
		const worked = countAt(tape, tape.frames - 1, tape.net.index.get('Oven')!);
		expect(worked).toBeGreaterThan(30);
		const { numbers, range } = statsOf(doc);
		expect(numbers[''][0].value).toBe(worked);
		expect(numbers[''][1].value).toBeCloseTo(worked / 96, 6);
		// Nothing is left to luck here, so the range is the line itself.
		doc.chart!.parts.forEach((id, k) => {
			for (let p = 0; p <= RANGE_POINTS; p++) {
				const is = countAt(tape, frameAt(tape, p), tape.net.index.get(id)!);
				expect({ id, p, low: range[k].low[p], high: range[k].high[p] }).toEqual({ id, p, low: is, high: is });
			}
		});
	});
	test('the table counts what was bought, not what was paid for it', () => {
		const { tape } = tapeOf('length: 40 rounds\nWork -> Coins\nCoins -> Next?\nNext? -> Hat: 5 coins\nchart: Hat');
		const lines = dayLines(tape, 'Hat', []);
		const all = lines.reduce((sum, { got }) => sum + got, 0);
		expect(all).toBe(lines[lines.length - 1].left);
		expect(all).toBeGreaterThan(5);
		expect(all).toBeLessThanOrEqual(8);
	});
	test('a source and a step have a line of their own in it', () => {
		const { tape } = tapeOf(oven.replace('chart: Oven, Dough', 'chart: Oven'));
		const lines = dayLines(tape, 'Oven', []);
		expect(lines.reduce((sum, { got }) => sum + got, 0)).toBe(lines[lines.length - 1].left);
		expect(lines.every(({ gone }) => gone === 0)).toBe(true);
	});
	test('a choice that a step pays for says how much it has', () => {
		const { tape } = tapeOf('length: 60 rounds\nOre -> Mill\nstep Mill: takes 4 rounds\nMill -> Next?: 3 coins\nNext? -> Hat: 10 coins');
		const i = tape.net.index.get('Next?')!;
		expect(tape.paid[i]).toBeGreaterThan(-1);
		const paid = new Set(Array.from({ length: tape.frames }, (_, f) => tape.table[f * tape.width + tape.paid[i]]));
		expect(paid.size).toBeGreaterThan(3);
		expect(Math.max(...paid)).toBeLessThan(10);
	});
});

describe('the big numbers', () => {
	const all = (key: string, choices = {}) => {
		const work = countUp(docOf(key), choices);
		while (work.more(50));
		return work.stats();
	};
	test('"days to 60 coins" is the average of the days in the runs themselves', () => {
		const doc = readFlowText('round: 1 h\nlength: 20 days\nWork: source, one every 1-3 h\nCoins: store\nWork -> Coins\nnumber First 60: days to 60 Coins').doc;
		const work = countUp(doc, {});
		while (work.more(50));
		const found = work.stats();
		let sum = 0;
		for (let run = 0; run < found.runs; run++) {
			const net = readyToRun(doc, { seed: (doc.seed + run * 7919) | 0 });
			const state = startRun(net);
			while (state.have[net.index.get(doc.numbers[0].part)!] < 60) playRound(net, state);
			sum += state.round / 24;
		}
		expect(found.numbers[''][0].value).toBeCloseTo(sum / found.runs, 6);
		expect(found.numbers[''][0].value).toBeGreaterThan(3);
		expect(found.numbers[''][0].value).toBeLessThan(7);
	});
	test('are the same however the work is cut up', () => {
		const slow = countUp(docOf('fight'), {});
		while (slow.more(0));
		expect(slow.stats()).toEqual(all('fight'));
	});
	test('a collection counts kinds, not doubles', () => {
		const doc = readFlowText('length: 400 rounds\nDig -> Finds\nstore Finds: 18 kinds\nnumber All: rounds to 18 Finds').doc;
		const work = countUp(doc, {});
		while (work.more(50));
		// On average 18 * (1 + 1/2 + ... + 1/18) = 63.
		expect(Math.abs(work.stats().numbers[''][0].value - 63)).toBeLessThan(8);
	});
	test('what is there from the start took no time', () => {
		const { doc } = readFlowText('length: 60 rounds\nstore Coins: start 100\nsource Work: 1 every 10 rounds\nWork -> Coins\nnumber so long: rounds to 70 Coins\nnumber for sure: chance of 70 Coins');
		const count = countUp(doc, {});
		while (count.more(50));
		expect(count.stats().numbers[''].map((one) => one.value)).toEqual([0, 100]);
	});
	test('say so when it does not happen in time', () => {
		const doc = readFlowText('round: 1 h\nlength: 2 days\nWork: source, one every 1 h\nCoins: store\nWork -> Coins\nnumber Far: days to 500 Coins').doc;
		const work = countUp(doc, {});
		while (work.more(50));
		expect(work.stats().numbers[''][0]).toMatchObject({ longer: true });
	});
});

test('passing over quiet rounds leaves a copy alone', () => {
	const net = readyToRun(docOf('club'), {});
	const state = startRun(net);
	playRound(net, state);
	const copy = copyState(state);
	const quiet = quietRounds(net, state);
	if (quiet > 0) passOver(net, state, quiet);
	expect(copy.round).toBe(1);
});

describe('a map made to be too much', () => {
	/** Milliseconds of work, not of waiting for a busy machine. */
	const busy = () => process.cpuUsage().user / 1000;
	const heavy = {
		'a million into a collection': 'length: 250000 rounds\nsource S: 1000000\nstore C: 5 kinds\nS -> C: 1000000\nnumber x: C at the end',
		'full stores in a circle': `length: 250000 rounds\n${Array.from({ length: 20 }, (_, i) => `store A${i}: start 1000000, limit 1000000\nstore B${i}: start 1000000, limit 1000000\nS${i} -> A${i}\nA${i} -> B${i}: 1000000\nB${i} -> A${i}: 1000000`).join('\n')}\nnumber x: A0 at the end`,
		'everything to everywhere': `length: 250000 rounds\n${Array.from({ length: 20 }, (_, i) => `source S${i}: 8`).join('\n')}\n${Array.from({ length: 160 }, (_, i) => `S${i % 20} -> G${Math.floor(i / 20)}`).join('\n')}\nnumber x: G0 at the end`,
		'sixty chances': `length: 250000 rounds\n${Array.from({ length: 29 }, (_, i) => `source S${i}: 400\nS${i} -> C${i}?: 400\nC${i}? -> G: 50%`).join('\n')}\nnumber x: G at the end`
	};
	for (const [what, text] of Object.entries(heavy)) {
		test(what, () => {
			const { doc, mistakes } = readFlowText(text);
			expect(mistakes).toEqual([]);
			const start = busy();
			const tape = recordRun(doc, {});
			const took = busy() - start;
			console.log(`${what}: ${Math.round(took)} ms, ${tape.rounds} rounds, ${tape.frames} frames, ${tape.what.length} moves`);
			expect(took).toBeLessThan(4000);
			expect(tape.cut).toBe(tape.rounds < 250_000);
			expect(tape.frames * tape.width + 2 * tape.what.length).toBeLessThan(5_000_000);
			expect([...recordRun(doc, {}).at]).toEqual([...tape.at]);
			// The averages take a breath in time, and come to an end.
			const work = countUp(doc, {}, [], tape.rounds);
			let longest = 0;
			let all = 0;
			for (let more = true; more; ) {
				const from = busy();
				more = work.more(6);
				const bite = busy() - from;
				longest = Math.max(longest, bite);
				all += bite;
			}
			console.log(`  averages: ${Math.round(all)} ms in bites of up to ${Math.round(longest)} ms, ${work.stats().runs} runs`);
			expect(longest).toBeLessThan(500);
			expect(all).toBeLessThan(20_000);
		}, 30_000);
	}
	test('an honest map is never cut', () => {
		for (const { key, text } of FLOW_EXAMPLES) {
			const doc = readFlowText(text).doc;
			const net = readyToRun(doc);
			const s = startRun(net);
			while (s.round < net.rounds) if (!playRound(net, s)) passOver(net, s, Math.min(quietRounds(net, s), net.rounds - s.round));
			console.log(`${key}: ${s.work} of ${FLOW_LIMITS.work}`);
			expect(s.work).toBeLessThan(FLOW_LIMITS.work / 4);
			expect(recordRun(doc, {}).cut).toBe(false);
		}
	});
});
