import { copyState, countOf, passOver, playRound, quietRounds, readyToRun, startRun, priceNow, type FlowNet, type FlowState } from './engine';
import { FLOW_LIMITS, type FlowChoices, type FlowDoc } from './types';

// ---------------------------------------------------------------------------
// A whole run, played ahead and written down. Map, day, visit, chart and table
// all read the same tape at the same place, so they can never disagree.
// ---------------------------------------------------------------------------

/** More rounds with something in them than this are put together two by two. */
const MOST_FRAMES = 24_000;
/** The same when so many things moved: a big map in which everything moves in every round. */
const MOST_MOVES = 600_000;

export interface FlowTape {
	doc: FlowDoc;
	choices: FlowChoices;
	net: FlowNet;
	/** Rounds in the run. */
	rounds: number;
	/** It would have gone on, but it was too much work. */
	cut: boolean;
	frames: number;
	/** The round after which each frame stands. */
	at: Int32Array;
	/** `frames` rows of `width` numbers: one per part, then the extras. */
	width: number;
	table: Float64Array;
	/**
	 * What moved, all frames one after the other: link (or -1 - part for what a chance let go) and how many.
	 * `from[f]` to `from[f + 1]` is what led to frame f: the counts of the frame before plus this are its own.
	 */
	from: Int32Array;
	what: Int32Array;
	many: Float64Array;
	/** Column with how far a timed step is, 0 to 1. -1 without one. */
	busy: Int32Array;
	/** Column with what a choice or a step costs next. -1 without one. */
	costs: Int32Array;
	/** Column with what a choice was paid so far. -1 without one. */
	paid: Int32Array;
	pace: Pace;
}

class Grow {
	data: Float64Array;
	length = 0;
	constructor(size: number) {
		this.data = new Float64Array(size);
	}
	push(value: number) {
		if (this.length === this.data.length) {
			const more = new Float64Array(this.data.length * 2);
			more.set(this.data);
			this.data = more;
		}
		this.data[this.length++] = value;
	}
}

export function recordRun(doc: FlowDoc, choices: FlowChoices = {}): FlowTape {
	const net = readyToRun(doc, choices);
	const s = startRun(net);
	const n = net.parts.length;
	const m = net.links.length;
	const busy = new Int32Array(n).fill(-1);
	const costs = new Int32Array(n).fill(-1);
	const paid = new Int32Array(n).fill(-1);
	let width = n;
	net.parts.forEach((part, i) => {
		if (net.takes[i] > 0) busy[i] = width++;
		if (part.kind !== 'choice' || !net.outs[i].length) return;
		costs[i] = width++;
		paid[i] = width++;
	});

	const at = new Grow(1024);
	const table = new Grow(1024 * width);
	const from = new Grow(1024);
	const what = new Grow(2048);
	const many = new Grow(2048);
	/** What moved since the last frame: by link, then what each chance let go. */
	const moves = new Float64Array(m + n);
	const writeMoves = () => {
		for (let e = 0; e < m + n; e++) {
			if (!moves[e]) continue;
			what.push(e < m ? e : m - 1 - e);
			many.push(moves[e]);
			moves[e] = 0;
		}
	};
	const frame = (round: number) => {
		from.push(what.length);
		writeMoves();
		at.push(round);
		for (let i = 0; i < n; i++) table.push(net.parts[i].kind === 'rule' ? ruleCount(net, s, i) : countOf(net, s, i));
		for (let i = 0; i < n; i++) {
			if (busy[i] >= 0) table.push(s.job[i] > 0 ? 1 - s.job[i] / s.long[i] : 0);
			if (costs[i] < 0) continue;
			table.push(priceNow(net, s, net.outs[i][s.pick[i]]));
			table.push(s.paid[i]);
		}
	};
	frame(0);
	const working = new Uint8Array(n);
	let every = 1;
	let skipped = 0;
	let last = 0;
	let before = false;
	while (s.round < net.rounds && s.work < FLOW_LIMITS.work) {
		const moved = playRound(net, s);
		let news = moved;
		for (let i = 0; i < n; i++) {
			if (busy[i] < 0) continue;
			const now = s.job[i] > 0 ? 1 : 0;
			if (now !== working[i]) news = true;
			working[i] = now;
		}
		if (moved) for (let l = 0; l < m; l++) moves[l] += s.moved[l];
		if (moved) for (let i = 0; i < n; i++) moves[m + i] += s.lost[i];
		// The count of a rule starts over with the day.
		if (net.usesToday && (net.cycle === 1 ? before : s.round % net.cycle === 1)) news = true;
		before = moved;
		if (news) {
			last = s.round;
			if (++skipped >= every) {
				skipped = 0;
				frame(last);
				if ((at.length >= MOST_FRAMES || what.length >= MOST_MOVES) && at.length % 2) {
					halve();
					every *= 2;
				}
			}
		}
		if (!moved) {
			const quiet = Math.min(quietRounds(net, s), net.rounds - s.round);
			if (quiet > 0) passOver(net, s, quiet);
		}
	}
	if (skipped) frame(last);
	from.push(what.length);
	return {
		doc, choices, net, rounds: s.round, cut: s.round < net.rounds, frames: at.length, at: Int32Array.from(at.data.subarray(0, at.length)), width, table: table.data.slice(0, table.length),
		from: Int32Array.from(from.data.subarray(0, from.length)), what: Int32Array.from(what.data.subarray(0, what.length)), many: many.data.slice(0, many.length), busy, costs, paid, pace: paceOf(doc, net)
	};

	/** Puts frames together two by two, and what moved in both of them too. The first one stays by itself. */
	function halve() {
		from.push(what.length);
		what.length = many.length = 0;
		let to = 1;
		for (let f = 2; f < at.length; f += 2) {
			for (let e = from.data[f - 1]; e < from.data[f + 1]; e++) moves[what.data[e] < 0 ? m - 1 - what.data[e] : what.data[e]] += many.data[e];
			from.data[to] = what.length;
			// Over the old ones: two frames never have more to write than they had apart.
			writeMoves();
			at.data[to] = at.data[f];
			table.data.copyWithin(to * width, f * width, (f + 1) * width);
			to++;
		}
		at.length = to;
		table.length = to * width;
		from.length = to;
	}
}

/** What the rule on this part looks at. */
function ruleCount(net: FlowNet, s: FlowState, i: number): number {
	const rule = net.rules.find((one) => one.part === i);
	return rule ? (rule.today ? s.today[rule.of] : countOf(net, s, rule.of)) : 0;
}

/** The last frame at or before this round. */
export function frameAt(tape: FlowTape, round: number): number {
	let low = 0;
	let high = tape.frames - 1;
	while (low < high) {
		const mid = (low + high + 1) >> 1;
		if (tape.at[mid] <= round) low = mid;
		else high = mid - 1;
	}
	return low;
}

export const countAt = (tape: FlowTape, frame: number, part: number): number => tape.table[frame * tape.width + part];

export function ruleIsOn(tape: FlowTape, frame: number, part: number): boolean {
	const rule = tape.net.rules.find((one) => one.part === part);
	if (!rule) return false;
	const count = countAt(tape, frame, part);
	return rule.when === 'over' ? count > rule.than : rule.when === 'under' ? count < rule.than : count >= rule.than;
}

/** How far a timed step is at this round, between two frames too. */
export function progressAt(tape: FlowTape, frame: number, part: number, round: number): number {
	const column = tape.busy[part];
	if (column < 0) return 0;
	const then = tape.table[frame * tape.width + column];
	const next = frame + 1 < tape.frames ? tape.table[(frame + 1) * tape.width + column] : then;
	const gap = frame + 1 < tape.frames ? tape.at[frame + 1] - tape.at[frame] : 1;
	const part01 = Math.min(1, Math.max(0, (round - tape.at[frame]) / Math.max(1, gap)));
	// It ends at 0 again when the thing is done.
	return then > 0 || next > then ? then + ((next > then ? next : 1) - then) * part01 : 0;
}

// ---------------------------------------------------------------------------
// How fast it is shown
// ---------------------------------------------------------------------------

/** Seconds of watching. A day of playing takes about 14, the hours in between are over in no time. */
export interface Pace {
	/** After so many rounds it is all the same again. */
	cycle: number;
	/** Seconds from the start of a day to each of its rounds, one more than there are rounds. */
	inDay: Float64Array;
	/** Seconds a whole day takes. */
	day: number;
}

const AWAY_SECONDS = 0.7;

function paceOf(doc: FlowDoc, net: FlowNet): Pace {
	const visit = net.visit;
	const active = visit ? visit.reduce((sum, v) => sum + (v >= 0 ? 1 : 0), 0) : 0;
	const cycle = active ? net.day : net.cycle;
	const weight = new Float64Array(cycle);
	if (visit && active) {
		const rate = Math.max(active / 14, Math.min(8, active / 3));
		for (let i = 0; i < cycle; i++) {
			if (visit[i] >= 0) {
				weight[i] = 1 / rate;
				continue;
			}
			let end = i;
			while (end < cycle && visit[end] < 0) end++;
			for (let k = i; k < end; k++) weight[k] = Math.min(1 / rate, AWAY_SECONDS / (end - i));
			i = end - 1;
		}
	} else {
		const rate = doc.round ? Math.max(1.2, cycle / 12) : Math.min(4, Math.max(0.9, net.rounds / 150));
		weight.fill(1 / rate);
	}
	const inDay = new Float64Array(cycle + 1);
	for (let i = 0; i < cycle; i++) inDay[i + 1] = inDay[i] + weight[i];
	return { cycle, inDay, day: inDay[cycle] };
}

export function secondsAt(pace: Pace, round: number): number {
	const day = Math.floor(round / pace.cycle);
	const rest = round - day * pace.cycle;
	const whole = Math.min(pace.cycle - 1, Math.floor(rest));
	return day * pace.day + pace.inDay[whole] + (pace.inDay[whole + 1] - pace.inDay[whole]) * (rest - whole);
}

export function roundAt(pace: Pace, seconds: number): number {
	const day = Math.floor(seconds / pace.day);
	const rest = seconds - day * pace.day;
	let low = 0;
	let high = pace.cycle - 1;
	while (low < high) {
		const mid = (low + high + 1) >> 1;
		if (pace.inDay[mid] <= rest) low = mid;
		else high = mid - 1;
	}
	const long = pace.inDay[low + 1] - pace.inDay[low];
	return day * pace.cycle + low + (long > 0 ? Math.min(1, (rest - pace.inDay[low]) / long) : 0);
}

/** One long line per day: what came in, what went out, what is left. */
export interface DayLine {
	day: number;
	got: number;
	gone: number;
	left: number;
	/** What the marked parts got that day. */
	marks: number[];
}

export function dayLines(tape: FlowTape, part: string, marks: readonly string[], most = 400): DayLine[] {
	const { net } = tape;
	const i = net.index.get(part);
	if (i === undefined) return [];
	const marked = marks.map((id) => net.index.get(id) ?? -1);
	// Only a store has things going in and out of it. Anything else only ever counts up, a goal behind a choice by what was bought.
	const store = net.parts[i].kind === 'store';
	const lines: DayLine[] = [];
	const lineAt = (day: number) => {
		while (lines.length <= day && lines.length < most) lines.push({ day: lines.length + 1, got: 0, gone: 0, left: lines[lines.length - 1]?.left ?? countAt(tape, 0, i), marks: marks.map(() => 0) });
		return lines[Math.min(day, lines.length - 1)];
	};
	for (let f = 1; f < tape.frames; f++) {
		const line = lineAt(Math.floor((tape.at[f] - 1) / net.cycle));
		if (!store) line.got += countAt(tape, f, i) - countAt(tape, f - 1, i);
		else for (let e = tape.from[f]; e < tape.from[f + 1]; e++) {
			const l = tape.what[e];
			if (l < 0) continue;
			if (net.to[l] === i) line.got += tape.many[e];
			if (net.from[l] === i) line.gone += tape.many[e];
		}
		line.left = countAt(tape, f, i);
		marked.forEach((m, k) => {
			if (m >= 0) line.marks[k] += countAt(tape, f, m) - countAt(tape, f - 1, m);
		});
	}
	lineAt(Math.ceil(tape.rounds / net.cycle) - 1);
	return lines;
}

/** Rounds in which these parts got something, with the part. */
export function marksOf(tape: FlowTape, ids: readonly string[]): { round: number; frame: number; part: string }[] {
	const found: { round: number; frame: number; part: string }[] = [];
	const parts = ids.map((id) => tape.net.index.get(id) ?? -1).filter((i) => i >= 0);
	for (let f = 1; f < tape.frames; f++) for (const i of parts) if (countAt(tape, f, i) > countAt(tape, f - 1, i)) found.push({ round: tape.at[f], frame: f, part: tape.net.parts[i].id });
	return found;
}

export { copyState };
