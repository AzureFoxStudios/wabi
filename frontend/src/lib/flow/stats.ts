import { countOf, passOver, playRound, playerOf, quietRounds, readyToRun, roundsIn, startRun, dialValues, valueOf, type FlowNet } from './engine';
import { FLOW_LIMITS, type FlowChoices, type FlowDoc, type Measure } from './types';

// ---------------------------------------------------------------------------
// The big numbers: not one lucky run but the average over many. How many runs
// depends only on the map, so everybody who opens it reads the same numbers.
// ---------------------------------------------------------------------------

/** Points across the run for the usual range behind the line. */
export const RANGE_POINTS = 96;

export interface MeasureResult {
	/** NaN: not once in the whole run. */
	value: number;
	/** The run was too short in more than half of them: it takes longer than this. */
	longer: boolean;
	/** The middle 80 of 100 runs. */
	low: number;
	high: number;
}
export interface FlowStats {
	runs: number;
	/** By player name, '' without players: one result per number. */
	numbers: Record<string, MeasureResult[]>;
	/** Per line of the chart: where 80 of 100 runs are, at even steps through the run. */
	range: { low: number[]; high: number[] }[];
}

interface Job {
	player: string;
	choices: FlowChoices;
	wants: boolean;
	seeds: number;
	done: number;
	values: number[][];
	missed: number[];
	points: number[][][];
	net: FlowNet | null;
}

const MOST_RUNS = 150;
const FEWEST_RUNS = 12;
/** For a map that takes a phone seconds to play once. */
const FEWEST_HEAVY = 3;
/** What is done before the next look at the clock, in the engine's own measure. */
const BITE = 10_000;
/** Rounds with something in them that all runs of one player may cost together. */
const WORK = 60_000;

const at = (sorted: number[], share: number) => sorted[Math.min(sorted.length - 1, Math.floor(share * sorted.length))];

export function perUnit(doc: FlowDoc, measure: Measure): number {
	return roundsIn(doc, 1, measure.unit ?? 'cycle');
}

/**
 * Works through all runs in small bites: every call goes on for about so many milliseconds and says
 * whether there is more. The caller decides when to take a breath. `rounds`: no further than the run people see.
 */
export function countUp(doc: FlowDoc, choices: FlowChoices, players: readonly string[] = [], rounds = Infinity): { more: (ms?: number) => boolean; stats: () => FlowStats } {
	const chosen = playerOf(doc, choices)?.name ?? '';
	const measures = doc.numbers;
	const parts = doc.chart?.parts ?? [];
	const names = new Set<string>([chosen, ...measures.flatMap((measure) => measure.as ?? []), ...players]);
	const jobs: Job[] = [...names].map((player) => ({ player, choices: { ...choices, player }, wants: player === chosen, seeds: MOST_RUNS, done: 0, values: measures.map(() => []), missed: measures.map(() => 0), points: parts.map(() => Array.from({ length: RANGE_POINTS + 1 }, () => [])), net: null }));
	const dials = dialValues(doc, choices);

	function* one(job: Job): Generator<void> {
		const net = (job.net ??= readyToRun(doc, job.choices));
		net.seed = ((choices.seed ?? doc.seed) + job.done * 7919) | 0;
		net.rounds = Math.min(net.rounds, rounds);
		const s = startRun(net);
		const goals = measures.map((measure) => ({ i: net.index.get(measure.part) ?? -1, need: valueOf(measure.count, dials, 1), at: -1, kind: measure.kind }));
		const lines = job.wants ? parts.map((id) => net.index.get(id) ?? -1) : [];
		let next = 0;
		const note = (until: number) => {
			for (; next <= RANGE_POINTS && (next * net.rounds) / RANGE_POINTS <= until; next++) lines.forEach((i, k) => job.points[k][next].push(i < 0 ? 0 : countOf(net, s, i)));
		};
		const reached = () => {
			for (const goal of goals) if (goal.at < 0 && goal.i >= 0 && (goal.kind === 'time' || goal.kind === 'chance') && (net.kinds[goal.i] ? s.have[goal.i] : net.start[goal.i] + total(goal.i)) >= goal.need) goal.at = s.round;
		};
		// It may all be there from the start.
		reached();
		let busy = 0;
		let breath = BITE;
		while (s.round < net.rounds && s.work < FLOW_LIMITS.work) {
			// Up to the end of this round it is what it is now, and so is the line people see.
			note(s.round + 1 - 1e-9);
			const moved = playRound(net, s);
			if (s.work > breath) {
				breath = s.work + BITE;
				yield;
			}
			if (moved) {
				busy++;
				reached();
			}
			if (!moved) {
				const quiet = Math.min(quietRounds(net, s), net.rounds - s.round);
				if (quiet > 0) passOver(net, s, quiet);
			}
		}
		note(net.rounds);
		/** Everything that ever came, also what is gone again. */
		function total(i: number): number {
			return net.parts[i].kind === 'step' ? s.worked[i] : s.got[i];
		}
		goals.forEach((goal, k) => {
			const measure = measures[k];
			if (goal.i < 0) job.missed[k]++;
			else if (goal.kind === 'per') job.values[k].push((total(goal.i) / s.round) * perUnit(doc, measure));
			else if (goal.kind === 'end') job.values[k].push(countOf(net, s, goal.i));
			else if (goal.kind === 'chance') job.values[k].push(goal.at >= 0 ? 100 : 0);
			else if (goal.at >= 0) job.values[k].push(goal.at / perUnit(doc, measure));
			else job.missed[k]++;
		});
		if (job.done === 0) job.seeds = Math.min(MOST_RUNS, Math.max(FEWEST_RUNS, Math.floor(WORK / Math.max(1, busy))), Math.max(FEWEST_HEAVY, Math.floor((3 * FLOW_LIMITS.work) / Math.max(1, s.work))));
		job.done++;
	}

	let now: Generator<void> | null = null;
	return {
		more(ms = 6) {
			const until = performance.now() + ms;
			do {
				if (!now) {
					// Everybody a little, so that no number waits for the others.
					const job = jobs.filter((other) => other.done < other.seeds).sort((a, b) => a.done / a.seeds - b.done / b.seeds)[0];
					if (!job) return false;
					now = one(job);
				}
				if (now.next().done) now = null;
			} while (performance.now() < until);
			return true;
		},
		stats() {
			const numbers: Record<string, MeasureResult[]> = {};
			for (const { player } of jobs) {
				numbers[player] = measures.map((measure, k) => {
					// A number "as All day" is the same whoever is chosen.
					const job = jobs.find((other) => other.player === (measure.as ?? player)) ?? jobs[0];
					const sorted = [...job.values[k]].sort((a, b) => a - b);
					const runs = sorted.length + job.missed[k];
					if (!sorted.length || job.missed[k] * 2 > runs) return { value: Number.NaN, longer: runs > 0, low: Number.NaN, high: Number.NaN };
					return { value: sorted.reduce((sum, n) => sum + n, 0) / sorted.length, longer: false, low: at(sorted, 0.1), high: at(sorted, 0.9) };
				});
			}
			const range = parts.map((_, k) => {
				const points = jobs[0].points[k].map((point) => [...point].sort((a, b) => a - b));
				return { low: points.map((point) => at(point, 0.1) ?? 0), high: points.map((point) => at(point, 0.9) ?? 0) };
			});
			return { runs: jobs[0].done, numbers, range };
		}
	};
}
