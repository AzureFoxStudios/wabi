import { describe, expect, test } from 'bun:test';
import { copyState, passOver, playRound, quietRounds, readyToRun, startRun } from './engine';
import { FLOW_EXAMPLES } from './examples';
import { countUp } from './stats';
import { countAt, frameAt, marksOf, recordRun, roundAt, secondsAt } from './tape';
import { readFlowText } from './text';

const docOf = (key: string) => readFlowText(FLOW_EXAMPLES.find((one) => one.key === key)!.text).doc;

describe('the tape', () => {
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
