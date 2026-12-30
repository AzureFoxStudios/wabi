import { UNIT_WORDS } from './amount';
import { FLOW_LIMITS, type FlowChoices, type FlowDoc, type Link, type Num, type Part, type Span, type TimeUnit } from './types';

// ---------------------------------------------------------------------------
// The one engine. No Svelte, no canvas, no clock of its own: the same map, the
// same choices and the same seed always give the same run, on every device.
//
// How a round works:
//  - Every count is read first, then everything moves at once. What arrives in
//    a round can only leave in the next one.
//  - A source makes something when its time has come. What nobody takes is not made.
//  - A store with "while" keeps what it has until somebody does that.
//  - A step collects per link and works when every input is full and everything
//    it gives fits. It works whole or not at all.
//  - A chance rolls for each thing the moment it arrives. What is rolled never
//    changes; while something waits for room, nothing new gets in. "1 in 6, 10 gems"
//    gives ten for each one that wins.
//  - A choice waits until the whole price is there, and then takes it at once.
//    A goal behind it counts what was bought, not what was paid.
//  - A collection keeps one of each kind. What is there already is a double, and
//    only doubles leave it.
//  - Too little for every link: shared evenly in whole things. What is left over
//    goes one each in the order the links are written, and that order moves on every round.
//  - A full store takes nothing. What leaves it in the same round counts as room.
//    Steps come first there, because they cannot give a part of what they make.
//  - Rules read the counts at the start of the round.
// ---------------------------------------------------------------------------

/** After this many growing rounds in a row a store is piling up. */
export const PILING_ROUNDS = 10;

const SOURCE = 0;
const STORE = 1;
const STEP = 2;
const CHANCE = 3;
const CHOICE = 4;
const RULE = 5;
const EXIT = 6;
const GOAL = 7;
const KIND: Record<Part['kind'], number> = { source: SOURCE, store: STORE, step: STEP, chance: CHANCE, choice: CHOICE, rule: RULE, exit: EXIT, goal: GOAL };

/** A finished job that found no room. It tries again whenever something else moves. */
const STUCK = 0.5;

interface NetRule {
	part: number;
	of: number;
	when: 'over' | 'under' | 'has';
	today: boolean;
	than: number;
	then: 'slow' | 'stop' | 'open';
	speed: number;
	on: Int32Array;
}

/** A map made ready to run: plain numbers in arrays. */
export interface FlowNet {
	parts: Part[];
	links: Link[];
	index: Map<string, number>;
	linkIndex: Map<string, number>;
	kind: Uint8Array;
	key: Int32Array;
	from: Int32Array;
	to: Int32Array;
	amount: Float64Array;
	first: Float64Array;
	more: Float64Array;
	share: Float64Array;
	outs: Int32Array[];
	ins: Int32Array[];
	start: Float64Array;
	limit: Float64Array;
	kinds: Float64Array;
	gives: Float64Array;
	odds: Float64Array;
	every: Float64Array;
	everyTo: Float64Array;
	/** Hundredths of a round a step works. 0: it is done in the same round. */
	takes: Float64Array;
	takesTo: Float64Array;
	/** Per source or store: 1 for each doing it gives something in, or null for always. */
	during: (Uint8Array | null)[];
	hours: ([number, number] | null)[];
	/** Per choice: the out link that is always taken, or -1 for in turn. */
	fixed: Int32Array;
	rules: NetRule[];
	/** After so many rounds a new day begins, or whatever the map calls it. */
	cycle: number;
	/** Rounds once around the clock. The same as `cycle` on a map without one. */
	day: number;
	/** What is being done in each round of the day, or null without players. -1: nobody plays. */
	doing: Int16Array | null;
	/** Which visit, the same way. */
	visit: Int16Array | null;
	/** Rounds until the day changes in some way, per round of the day. */
	until: Int32Array;
	doings: string[];
	/** Rounds in the whole run. */
	rounds: number;
	seed: number;
	usesToday: boolean;
	/** What it costs to go through everything once. */
	weight: number;
}

export interface FlowState {
	round: number;
	/** What the run has cost so far, see FLOW_LIMITS.work. */
	work: number;
	have: Float64Array;
	/** Doubles in a collection that nobody took yet. */
	spare: Float64Array;
	/** What a step has collected, by link. */
	held: Float64Array;
	/** What a chance or a choice still has to pass on, by link. */
	wait: Float64Array;
	/** What a choice was paid so far. More than the price when a step put down more than was asked. */
	paid: Float64Array;
	/** 1 for a choice that nobody has paid for since it last bought something. */
	fresh: Uint8Array;
	/** Hundredths of a round since a source gave, or since a slowed part moved something. */
	clock: Float64Array;
	/** Hundredths of a round until a source gives. */
	need: Float64Array;
	/** Hundredths of a round a step still works, and how long this time is altogether. */
	job: Float64Array;
	long: Float64Array;
	worked: Float64Array;
	/** How often each link out of a choice was taken. */
	times: Float64Array;
	pick: Int32Array;
	today: Float64Array;
	got: Float64Array;
	grew: Int32Array;
	/** For how many rounds in a row the same wanted to move and nothing could. Every round somebody else is first in line. */
	still: number;
	/** After so many of those, everybody was first in line once, and nothing moves until something else happens. 1 where nobody has to wait for a turn. */
	turns: number;
	/** What wanted to move in those rounds. Something else, and every order has to be tried again. */
	wanted: number;
	/** Rules that are on. */
	on: Uint8Array;
	/** What went along each link in the last round. */
	moved: Float64Array;
	/** What a chance let go of in the last round. */
	lost: Float64Array;
}

// ---------------------------------------------------------------------------
// Making ready
// ---------------------------------------------------------------------------

/** A month is thirty days, unless the map says what a month is. */
export const SECONDS: Record<Exclude<TimeUnit, 'round' | 'cycle'>, number> = { s: 1, min: 60, h: 3600, day: 86400, week: 604_800, month: 2_592_000, year: 31_536_000 };

/** Seconds in a round. A map without a clock has them too when it says how many rounds a day is, or a week. 0: nobody knows. */
export function secondsInRound(doc: Pick<FlowDoc, 'round' | 'cycle'>): number {
	const long = UNIT_WORDS[doc.cycle.name.toLowerCase()];
	return doc.round || (doc.cycle.rounds > 1 && long && long in SECONDS ? SECONDS[long as keyof typeof SECONDS] / doc.cycle.rounds : 0);
}

/** How many rounds a stretch of time is. When nobody knows how long a round is, every unit is one. */
export function roundsIn(doc: Pick<FlowDoc, 'round' | 'cycle'>, n: number, unit: TimeUnit): number {
	if (unit === 'cycle') return n * doc.cycle.rounds;
	const seconds = secondsInRound(doc);
	if (unit === 'round' || !seconds) return n;
	const rounds = (n * SECONDS[unit]) / seconds;
	// Twelve months are a year and four weeks a month, whatever thirty days make of that.
	const near = Math.round(rounds);
	const inMonths = doc.round ? doc.round % SECONDS.month === 0 : /^(?:month|year)$/.test(UNIT_WORDS[doc.cycle.name.toLowerCase()] ?? '');
	return near && inMonths && Math.abs(rounds / near - 1) < 0.1 ? near : rounds;
}

/** Rounds once around the clock, whatever the map counts its days as. */
export const roundsInDay = (doc: Pick<FlowDoc, 'round' | 'cycle'>): number => (doc.round ? Math.max(1, Math.round(SECONDS.day / doc.round)) : doc.cycle.rounds);

/** The value of a number or of the dial it names. */
export function valueOf(num: Num | undefined, dials: Record<string, number>, fallback: number): number {
	const n = typeof num === 'string' ? dials[num.toLowerCase()] : num;
	return typeof n === 'number' && Number.isFinite(n) ? n : fallback;
}

/** What every dial stands at, by its name in small letters: people don't write {price} the same way twice. */
export function dialValues(doc: FlowDoc, choices: FlowChoices = {}): Record<string, number> {
	const values: Record<string, number> = Object.create(null);
	for (const dial of doc.dials) {
		const turned = choices.dials?.[dial.name];
		values[dial.name.toLowerCase()] = turned === undefined || !Number.isFinite(turned) ? dial.value : Math.min(dial.max, Math.max(dial.min, turned));
	}
	return values;
}

function hash(text: string): number {
	let h = 0x811c9dc5;
	for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
	return h | 0;
}

/** From 0 up to 1. Depends only on what it is asked, never on what was rolled before. */
export function roll(seed: number, key: number, round: number, turn: number): number {
	let h = Math.imul(seed ^ key, 0x9e3779b1) ^ Math.imul(round + 1, 0x85ebca6b) ^ Math.imul(turn + 1, 0xc2b2ae35);
	h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d);
	h = Math.imul(h ^ (h >>> 12), 0x297a2d39);
	h ^= h >>> 15;
	return (h >>> 0) / 4294967296;
}

export const canGiveTo = (from: Part, to: Part): boolean =>
	from !== to && from.kind !== 'exit' && from.kind !== 'goal' && from.kind !== 'rule' && to.kind !== 'source' && to.kind !== 'rule';

const whole = (n: number, max: number = FLOW_LIMITS.count) => Math.min(max, Math.max(0, Math.floor(n)));

export function readyToRun(doc: FlowDoc, choices: FlowChoices = {}): FlowNet {
	const dials = dialValues(doc, choices);
	const edited = (id: string, field: string, num: Num | undefined, fallback: number) => valueOf(choices.edits?.[`${id}.${field}`] ?? num, dials, fallback);
	const off = new Set(choices.off ?? []);
	const parts = doc.parts.filter((part) => !(choices.built && part.planned) && !(part.kind === 'rule' && off.has(part.id)));
	const index = new Map(parts.map((part, i) => [part.id, i]));
	const n = parts.length;

	const links = doc.links.filter((link) => {
		if (link.remark) return false;
		const from = parts[index.get(link.from) ?? -1];
		const to = parts[index.get(link.to) ?? -1];
		return !!from && !!to && canGiveTo(from, to) && (from.kind === 'chance' || edited(link.id, 'amount', link.amount, 1) >= 1);
	});
	const m = links.length;

	const cycle = Math.min(FLOW_LIMITS.rounds, Math.max(1, Math.round(doc.cycle.rounds)));
	const net: FlowNet = {
		parts,
		links,
		index,
		linkIndex: new Map(links.map((link, i) => [link.id, i])),
		kind: Uint8Array.from(parts, (part) => KIND[part.kind]),
		key: Int32Array.from(parts, (part) => hash(part.id)),
		from: Int32Array.from(links, (link) => index.get(link.from)!),
		to: Int32Array.from(links, (link) => index.get(link.to)!),
		amount: Float64Array.from(links, (link) => Math.max(parts[index.get(link.from)!].kind === 'chance' ? 0 : 1, whole(edited(link.id, 'amount', link.amount, 1)))),
		first: Float64Array.from(links, (link) => (link.first === undefined ? -1 : Math.max(1, whole(valueOf(link.first, dials, 1))))),
		more: Float64Array.from(links, (link) => whole(valueOf(link.more, dials, 0))),
		share: Float64Array.from(links, (link) => Math.min(100, Math.max(0, edited(link.id, 'share', link.share, 0)))),
		outs: [],
		ins: [],
		start: new Float64Array(n),
		limit: new Float64Array(n).fill(Infinity),
		kinds: new Float64Array(n),
		gives: new Float64Array(n),
		odds: new Float64Array(n).fill(100),
		every: new Float64Array(n).fill(100),
		everyTo: new Float64Array(n).fill(100),
		takes: new Float64Array(n),
		takesTo: new Float64Array(n),
		during: parts.map(() => null),
		hours: parts.map((part) => (part.kind === 'source' && part.hours ? part.hours : null)),
		fixed: new Int32Array(n).fill(-1),
		rules: [],
		cycle,
		day: Math.min(FLOW_LIMITS.rounds, roundsInDay(doc)),
		doing: null,
		visit: null,
		until: new Int32Array(0),
		doings: doc.doings.map((doing) => doing.key),
		rounds: Math.max(1, Math.min(FLOW_LIMITS.rounds, Math.round(doc.length * cycle))),
		seed: (choices.seed ?? doc.seed) | 0,
		usesToday: false,
		weight: n + m
	};

	const outs: number[][] = parts.map(() => []);
	const ins: number[][] = parts.map(() => []);
	for (let l = 0; l < m; l++) {
		outs[net.from[l]].push(l);
		ins[net.to[l]].push(l);
	}
	net.outs = outs.map((list) => Int32Array.from(list));
	net.ins = ins.map((list) => Int32Array.from(list));

	// Out of a chance, a link without a share is what the others leave.
	parts.forEach((part, i) => {
		if (part.kind !== 'chance') return;
		const open = outs[i].filter((l) => links[l].share === undefined && choices.edits?.[`${links[l].id}.share`] === undefined);
		const left = Math.max(0, 100 - outs[i].reduce((sum, l) => sum + net.share[l], 0));
		for (const l of open) net.share[l] = left / open.length;
		// More than everything can't be given away: the last ones get what is left.
		let rest = 100;
		for (const l of outs[i]) rest -= net.share[l] = Math.min(rest, net.share[l]);
	});

	const hundredths = (span: Span | undefined, end: 'from' | 'to', least: number) => (span ? Math.max(least, Math.round(roundsIn(doc, span[end], span.unit) * 100)) : least);
	parts.forEach((part, i) => {
		if (part.during?.length) net.during[i] = Uint8Array.from(net.doings, (key) => (part.during!.includes(key) ? 1 : 0));
		if (part.kind === 'source') {
			net.gives[i] = whole(edited(part.id, 'gives', part.gives, 1));
			for (const l of outs[i]) if (links[l].all && net.kind[net.to[l]] !== STEP && choices.edits?.[`${links[l].id}.amount`] === undefined) net.amount[l] = Math.max(1, net.gives[i]);
			net.odds[i] = Math.min(100, Math.max(0, edited(part.id, 'odds', part.odds, 100)));
			const pace = choices.edits?.[`${part.id}.every`];
			net.every[i] = pace === undefined ? hundredths(part.every, 'from', 100) : Math.max(100, Math.round(roundsIn(doc, pace, part.every?.unit ?? 'round') * 100));
			net.everyTo[i] = pace === undefined ? Math.max(net.every[i], hundredths(part.every, 'to', 100)) : net.every[i];
		} else if (part.kind === 'store') {
			net.kinds[i] = part.kinds ? Math.max(1, whole(part.kinds)) : 0;
			const limit = whole(edited(part.id, 'limit', part.limit, 0));
			if (limit > 0 && !net.kinds[i]) net.limit[i] = limit;
			net.start[i] = Math.min(net.kinds[i] || net.limit[i], whole(edited(part.id, 'start', part.start, 0)));
		} else if (part.kind === 'step') {
			net.takesTo[i] = Math.max(hundredths(part.takes, 'from', 0), hundredths(part.takes, 'to', 0));
			net.takes[i] = net.takesTo[i] > 100 ? hundredths(part.takes, 'from', 100) : 0;
		} else if (part.kind === 'choice') {
			const link = net.linkIndex.get(choices.picks?.[part.id] ?? '');
			if (link !== undefined && net.from[link] === i) net.fixed[i] = link;
		} else if (part.kind === 'rule' && part.rule) {
			const of = index.get(part.rule.of);
			if (of === undefined) return;
			net.rules.push({
				part: i,
				of,
				when: part.rule.when,
				today: !!part.rule.today,
				than: edited(part.id, 'than', part.rule.than, 0),
				then: part.rule.then,
				// In steps that add up without a rest, or a third would come out differently round by round than all at once.
				speed: Math.ceil(Math.min(100, Math.max(0, edited(part.id, 'speed', part.rule.speed, 100))) * 2 ** 20) / 2 ** 20,
				on: Int32Array.from(new Set(part.rule.on.map((id) => index.get(id) ?? -1).filter((one) => one >= 0)))
			});
			net.weight += part.rule.on.length + 1;
			if (part.rule.today) net.usesToday = true;
		}
	});

	planTheDay(doc, choices, net);
	return net;
}

/** Writes out who does what in every round of a day, and how long nothing about it changes. */
function planTheDay(doc: FlowDoc, choices: FlowChoices, net: FlowNet): void {
	const { day } = net;
	const edges = new Set<number>();
	const wrap = (round: number) => ((Math.round(round) % day) + day) % day;
	for (const hours of net.hours) if (hours) for (const edge of hours) edges.add(wrap(edge));

	const player = playerOf(doc, choices);
	if (player && doc.doings.length) {
		net.doing = new Int16Array(day).fill(-1);
		net.visit = new Int16Array(day).fill(-1);
		player.visits.forEach((visit, v) => {
			let at = Math.round(visit.at);
			let left = day;
			for (const { doing, rounds } of visit.does) {
				const key = net.doings.indexOf(doing);
				const long = Math.max(0, Math.min(left, Math.round(rounds)));
				left -= long;
				edges.add(wrap(at));
				for (let i = 0; i < long; i++) {
					net.doing![wrap(at + i)] = key;
					net.visit![wrap(at + i)] = v;
				}
				at += long;
				edges.add(wrap(at));
			}
		});
	}

	net.until = new Int32Array(day);
	let next = day;
	for (let i = day - 1; i >= 0; i--) {
		net.until[i] = next - i;
		if (edges.has(i)) next = i;
	}
}

export function playerOf(doc: FlowDoc, choices: FlowChoices = {}): FlowDoc['players'][number] | null {
	const named = (name: string | undefined) => doc.players.find((one) => one.name === name);
	return named(choices.player) ?? named(doc.starts) ?? doc.players[0] ?? null;
}

export function startRun(net: FlowNet): FlowState {
	const n = net.parts.length;
	const m = net.links.length;
	const state: FlowState = {
		round: 0,
		work: 0,
		have: Float64Array.from(net.start),
		spare: new Float64Array(n),
		held: new Float64Array(m),
		wait: new Float64Array(m),
		paid: new Float64Array(n),
		fresh: new Uint8Array(n).fill(1),
		clock: new Float64Array(n),
		need: new Float64Array(n),
		job: new Float64Array(n),
		long: new Float64Array(n),
		worked: new Float64Array(n),
		times: new Float64Array(m),
		pick: new Int32Array(n),
		today: new Float64Array(n),
		got: new Float64Array(n),
		grew: new Int32Array(n),
		still: 0,
		turns: 1,
		wanted: 0,
		on: new Uint8Array(n),
		moved: new Float64Array(m),
		lost: new Float64Array(n)
	};
	for (let i = 0; i < n; i++) if (net.kind[i] === SOURCE) state.need[i] = drawTime(net, i, net.every[i], net.everyTo[i], 0);
	return state;
}

export function copyState(state: FlowState): FlowState {
	return Object.fromEntries(Object.entries(state).map(([key, value]) => [key, typeof value === 'number' ? value : value.slice()])) as unknown as FlowState;
}

/** Between two times. In whole rounds, each as likely as the next. */
function drawTime(net: FlowNet, i: number, from: number, to: number, round: number): number {
	return to > from ? from + Math.floor(roll(net.seed, net.key[i], round, 7) * (Math.floor((to - from) / 100) + 1)) * 100 : from;
}

// ---------------------------------------------------------------------------
// One round
// ---------------------------------------------------------------------------

/** Where it is up to the round who gets something, it goes round among so many. Several at once count together: 2 and 3 are 6. */
let inTurn = 1;
function takeTurns(among: number): void {
	const both = (a: number, b: number): number => (b ? both(b, a % b) : a);
	// More than any map has rounds.
	inTurn = Math.min(1e9, (inTurn / both(inTurn, among)) * among);
}

/** Even whole shares of `available`; the odd ones go one each, starting at `turn`. `matters`: it can change what moves who comes first. */
export function shareOut(available: number, wants: ArrayLike<number>, turn: number, given: Float64Array | number[] = new Array<number>(wants.length), matters = true): Float64Array | number[] {
	const n = wants.length;
	let sum = 0;
	let open = 0;
	for (let i = 0; i < n; i++) {
		given[i] = 0;
		if (wants[i] > 0) {
			sum += wants[i];
			open++;
		}
	}
	if (sum <= available) {
		for (let i = 0; i < n; i++) given[i] = Math.max(0, wants[i]);
		return given;
	}
	let left = available;
	while (left > 0 && open > 0) {
		const each = Math.floor(left / open);
		if (each === 0) {
			// `turn` counts among those that still want something.
			if (matters) takeTurns(open);
			let skip = turn % open;
			for (let i = 0; left > 0; i = (i + 1) % n) {
				if (given[i] >= wants[i]) continue;
				if (skip > 0) {
					skip--;
					continue;
				}
				given[i] += 1;
				left--;
			}
			break;
		}
		let still = 0;
		for (let i = 0; i < n; i++) {
			if (given[i] >= wants[i]) continue;
			const give = Math.min(each, wants[i] - given[i]);
			given[i] += give;
			left -= give;
			if (given[i] < wants[i]) still++;
		}
		open = still;
	}
	return given;
}

/** What link `l` costs when it was paid `n` times before. */
function price(net: FlowNet, l: number, n: number): number {
	const first = net.first[l];
	if (first >= 0 && n === 0) return first;
	return Math.min(FLOW_LIMITS.count, net.amount[l] + net.more[l] * (first >= 0 ? n - 1 : n));
}

/** What the next one costs, for the words beside a step. */
export function priceNow(net: FlowNet, state: FlowState, l: number): number {
	return price(net, l, net.kind[net.to[l]] === STEP ? state.worked[net.to[l]] : state.times[l]);
}

interface Scratch {
	speed: Float64Array;
	offer: Float64Array;
	ready: Uint8Array;
	works: Uint8Array;
	claimed: Uint8Array;
	want: Float64Array;
	flow: Float64Array;
	cap: Float64Array;
	/** Two lists as long as the most links on one part, one pair per length. */
	wants: Float64Array[];
	shares: Float64Array[];
}
const scratches = new WeakMap<FlowNet, Scratch>();

function scratchOf(net: FlowNet): Scratch {
	let scratch = scratches.get(net);
	if (!scratch) {
		const n = net.parts.length;
		const m = net.links.length;
		const lists = () => Array.from({ length: m + 1 }, (_, i) => new Float64Array(i));
		scratch = {
			speed: new Float64Array(n), offer: new Float64Array(n), ready: new Uint8Array(n), works: new Uint8Array(n), claimed: new Uint8Array(n),
			want: new Float64Array(n), flow: new Float64Array(m), cap: new Float64Array(m), wants: lists(), shares: lists()
		};
		scratches.set(net, scratch);
	}
	return scratch;
}

/** What a part counts: what is in it, how often it worked, or how much came through it. Numbers, rules and the chart all go by this. */
export function countOf(net: FlowNet, s: FlowState, i: number): number {
	const kind = net.kind[i];
	return kind === STEP ? s.worked[i] : kind === SOURCE || kind === CHANCE || kind === CHOICE ? s.got[i] : s.have[i];
}

/** How fast every part goes right now, in percent, and which rules are on. True when that is not as it was. */
function readRules(net: FlowNet, s: FlowState, speed: Float64Array): boolean {
	let other = false;
	speed.fill(100);
	for (const rule of net.rules) {
		const count = rule.today ? s.today[rule.of] : countOf(net, s, rule.of);
		const on = rule.when === 'over' ? count > rule.than : rule.when === 'under' ? count < rule.than : count >= rule.than;
		if (s.on[rule.part] !== (on ? 1 : 0)) other = true;
		s.on[rule.part] = on ? 1 : 0;
		if (rule.then === 'open' ? on : !on) continue;
		const to = rule.then === 'slow' ? rule.speed : 0;
		for (const i of rule.on) if (speed[i] > to) speed[i] = to;
	}
	return other;
}

function hasHours(net: FlowNet, i: number, round: number): boolean {
	const hours = net.hours[i];
	if (!hours) return true;
	const inDay = round % net.day;
	const [from, to] = hours;
	return from <= to ? inDay >= from && inDay < to : inDay >= from || inDay < to;
}

/** A source that is closed goes on waiting, and has the next one ready when it opens: "1 every day, 9 to 17" comes every day. */
function waitClosed(net: FlowNet, s: FlowState, i: number, rounds: number, speed: number): void {
	s.clock[i] = Math.max(s.clock[i], Math.min(s.clock[i] + rounds * speed, s.need[i] - speed));
}

function isOpen(net: FlowNet, i: number, round: number): boolean {
	if (!hasHours(net, i, round)) return false;
	const inDay = round % net.day;
	const during = net.during[i];
	if (!during || !net.doing) return true;
	const now = net.doing[inDay];
	return now >= 0 && during[now] === 1;
}

/** Plays one round, in place. True when something moved. */
export function playRound(net: FlowNet, s: FlowState): boolean {
	const n = net.parts.length;
	const m = net.links.length;
	const { kind, outs, ins, from, to } = net;
	const x = scratchOf(net);
	const { speed, offer, ready, works, claimed, want, flow, cap } = x;
	const t = s.round;
	// Where a day is a single round, a rule looks at the one before: this one has nothing yet.
	if (net.cycle > 1 && t % net.cycle === 0) s.today.fill(0);
	readRules(net, s, speed);
	if (net.cycle === 1) s.today.fill(0);
	let bought = false;
	// What a source gives now is gone in the next round, and a step that starts makes room.
	let offered = false;
	let started = false;

	for (let i = 0; i < n; i++) {
		offer[i] = 0;
		works[i] = 0;
		if (kind[i] === SOURCE) {
			if (speed[i] <= 0) continue;
			if (!hasHours(net, i, t)) waitClosed(net, s, i, 1, speed[i]);
			if (!isOpen(net, i, t)) continue;
			s.clock[i] += speed[i];
			if (s.clock[i] < s.need[i]) continue;
			s.clock[i] -= s.need[i];
			s.need[i] = drawTime(net, i, net.every[i], net.everyTo[i], t + 1);
			if (net.odds[i] >= 100 || roll(net.seed, net.key[i], t, 3) * 100 < net.odds[i]) offer[i] = net.gives[i];
			if (offer[i] > 0) offered = true;
			continue;
		}
		s.clock[i] = Math.min(100, s.clock[i] + speed[i]);
		ready[i] = speed[i] > 0 && s.clock[i] >= 100 && isOpen(net, i, t) ? 1 : 0;
		if (kind[i] === STEP) {
			const list = ins[i];
			const timed = net.takes[i] > 0;
			let full = list.length > 0 && outs[i].length > 0;
			if (full && !(timed && s.job[i] > 0)) for (const l of list) if (s.held[l] < price(net, l, s.worked[i])) full = false;
			if (!timed) {
				works[i] = full && ready[i] ? 1 : 0;
				continue;
			}
			if (full && s.job[i] === 0 && speed[i] > 0) {
				for (const l of list) s.held[l] -= price(net, l, s.worked[i]);
				s.worked[i]++;
				s.job[i] = s.long[i] = drawTime(net, i, net.takes[i], net.takesTo[i], t);
				started = true;
			}
			if (s.job[i] > 0 && speed[i] > 0) {
				if (s.job[i] !== STUCK) s.job[i] = Math.max(STUCK, s.job[i] - speed[i]);
				works[i] = s.job[i] === STUCK ? 1 : 0;
			}
		} else if (kind[i] === CHOICE) {
			want[i] = 0;
			claimed[i] = 0;
			const list = outs[i];
			let busy = list.length === 0 || !ready[i];
			for (const l of list) if (s.wait[l] > 0) busy = true;
			if (busy) continue;
			if (net.fixed[i] >= 0) s.pick[i] = list.indexOf(net.fixed[i]);
			else if (s.fresh[i]) for (let k = 0; k < list.length && shut(net, s, speed, list[s.pick[i] % list.length]); k++) s.pick[i] = (s.pick[i] + 1) % list.length;
			// What was left over the last time may be enough already.
			if (buy(net, s, i)) bought = true;
			else want[i] = choicePrice(net, s, i) - s.paid[i];
		}
	}

	let wanted = 0;
	for (let i = 0; i < n; i++) wanted = Math.imul(wanted ^ (((kind[i] === CHOICE ? want[i] : 0) * 4 + works[i] * 2 + ready[i]) | 0), 16_777_619) + i;
	const again = !started && wanted === s.wanted;
	s.wanted = wanted;
	inTurn = again ? s.turns : 1;
	if (!settle(net, s, x, true)) settle(net, s, x, false);

	// Everything moves at once.
	let any = bought;
	s.lost.fill(0);
	for (let l = 0; l < m; l++) {
		s.moved[l] = flow[l];
		if (flow[l] > 0) any = true;
	}
	for (let i = 0; i < n; i++) {
		const k = kind[i];
		let out = 0;
		for (const l of outs[i]) out += flow[l];
		let got = 0;
		for (const l of ins[i]) got += k === GOAL && kind[from[l]] === CHOICE ? (flow[l] > 0 ? 1 : 0) : flow[l];
		if (k === RULE) continue;
		if (k === SOURCE) {
			s.today[i] += out;
			s.got[i] += out;
			continue;
		}
		if (k === GOAL || k === EXIT ? got > 0 : out > 0) s.clock[i] = 0;
		if (got > 0) {
			s.today[i] += got;
			s.got[i] += got;
		}
		if (k === STEP) {
			const works1 = works[i] === 1;
			if (net.takes[i] > 0) {
				if (works1 && out > 0) s.job[i] = 0;
			} else if (works1) {
				for (const l of ins[i]) s.held[l] -= price(net, l, s.worked[i]);
				s.worked[i]++;
			}
			for (const l of ins[i]) s.held[l] += flow[l];
		} else if (k === CHANCE) {
			for (const l of outs[i]) s.wait[l] -= flow[l];
			if (got > 0) rollOut(net, s, i, got, t);
		} else if (k === CHOICE) {
			for (const l of outs[i]) {
				if (flow[l] <= 0) continue;
				s.wait[l] -= flow[l];
				if (s.wait[l] <= 0) s.times[l]++;
			}
			if (got > 0) {
				s.paid[i] += got;
				s.fresh[i] = 0;
				buy(net, s, i);
			}
		} else if (net.kinds[i] > 0) {
			s.spare[i] -= out;
			let g = 0;
			let doubles = 0;
			for (; g < got && s.have[i] < net.kinds[i]; g++) {
				if (roll(net.seed, net.key[i], t, 11 + g) * net.kinds[i] < s.have[i]) doubles++;
				else s.have[i]++;
			}
			s.work += g;
			// Once it has every kind, everything is a double.
			if (outs[i].length) s.spare[i] += doubles + got - g;
		} else {
			const now = s.have[i] + got - out;
			s.grew[i] = k === STORE && now > s.have[i] ? s.grew[i] + 1 : 0;
			s.have[i] = now;
		}
	}
	s.round = t + 1;
	// What came in and found no room changed nothing: when every order was tried before, that still holds.
	if (any || started || (offered && !(again && s.still >= s.turns))) [s.still, s.turns] = [0, 1];
	else if (!offered) [s.still, s.turns] = [again ? s.still + 1 : 1, inTurn];
	return any;
}

/** A way that leads nowhere right now, so that taking turns does not get stuck on it. */
function shut(net: FlowNet, s: FlowState, speed: Float64Array, l: number): boolean {
	const to = net.to[l];
	return speed[to] <= 0 || (net.kind[to] === STORE && !net.kinds[to] && s.have[to] >= net.limit[to]);
}

/** Takes what was picked when it is paid for. What is left over goes towards the next one. */
function buy(net: FlowNet, s: FlowState, i: number): boolean {
	const due = choicePrice(net, s, i);
	if (s.paid[i] < due) return false;
	s.wait[net.outs[i][s.pick[i]]] += due;
	s.paid[i] -= due;
	s.fresh[i] = 1;
	if (net.fixed[i] < 0) s.pick[i] = (s.pick[i] + 1) % net.outs[i].length;
	return true;
}

/** The price of what was picked. One that is paid and still on its way counts, so nothing is ever the first twice. */
function choicePrice(net: FlowNet, s: FlowState, i: number): number {
	const l = net.outs[i][s.pick[i]];
	const to = net.to[l];
	return price(net, l, net.kind[to] === STEP ? s.worked[to] + (s.held[l] > 0 ? 1 : 0) : s.times[l]);
}

function rollOut(net: FlowNet, s: FlowState, i: number, got: number, t: number): void {
	const outs = net.outs[i];
	// Many at once: most of them go by share, and only the last hundreds are rolled one by one.
	const rolled = Math.min(got, 400);
	s.work += rolled;
	const sure = got - rolled;
	let gone = got;
	// By how much it is up to each link, so that nothing falls between two of them.
	let share = 0;
	let given = 0;
	for (const l of outs) {
		share += net.share[l];
		const part = Math.floor((sure * share) / 100 + 1e-6) - given;
		s.wait[l] += part * net.amount[l];
		given += part;
		gone -= part;
	}
	for (let g = 0; g < rolled; g++) {
		let at = roll(net.seed, net.key[i], t, 11 + g) * 100;
		for (const l of outs) {
			if (at < net.share[l]) {
				s.wait[l] += net.amount[l];
				gone--;
				break;
			}
			at -= net.share[l];
		}
	}
	s.lost[i] = Math.max(0, gone);
}

/** Works out what goes along every link. False when it never comes to rest: only in tight loops of full stores with huge amounts. */
function settle(net: FlowNet, s: FlowState, x: Scratch, reuseRoom: boolean): boolean {
	const { kind, outs, ins, from, to } = net;
	const { offer, ready, claimed, want, flow, cap } = x;
	const n = net.parts.length;
	const m = net.links.length;
	const works = x.works;
	const t = s.round;
	const timed = (i: number) => net.takes[i] > 0;
	for (let l = 0; l < m; l++) {
		flow[l] = 0;
		cap[l] = kind[from[l]] === CHANCE || kind[from[l]] === CHOICE ? s.wait[l] : kind[to[l]] === CHOICE ? want[to[l]] : kind[to[l]] === STEP ? Math.max(net.amount[l], price(net, l, s.worked[to[l]])) : net.amount[l];
	}

	/** Whether there can be room behind this link at all. Who comes first does not matter among those that are full. */
	const mayFit = (l: number): boolean => {
		const i = to[l];
		if (kind[i] === STEP) return s.held[l] < price(net, l, s.worked[i]) || (reuseRoom && works[i] === 1 && !timed(i));
		return kind[i] !== STORE || net.kinds[i] > 0 || s.have[i] < net.limit[i] || (reuseRoom && outs[i].length > 0);
	};

	const passes = reuseRoom ? 200 : 100_000;
	for (let pass = 0; pass < passes; pass++) {
		s.work += net.weight;
		// What would leave each part, given what is still allowed.
		claimed.fill(0);
		for (let i = 0; i < n; i++) {
			const list = outs[i];
			if (!list.length) continue;
			if (kind[i] === STEP) {
				for (const l of list) flow[l] = works[i] ? net.amount[l] : 0;
				continue;
			}
			if (kind[i] === CHANCE || kind[i] === CHOICE) {
				for (const l of list) flow[l] = ready[i] ? Math.min(cap[l], s.wait[l]) : 0;
				continue;
			}
			let available = kind[i] === SOURCE ? offer[i] : ready[i] ? (net.kinds[i] ? s.spare[i] : s.have[i]) : 0;
			const wants = x.wants[list.length];
			for (let k = 0; k < list.length; k++) {
				const l = list[k];
				const goal = to[l];
				wants[k] = cap[l];
				// What comes in by itself goes to a choice as it comes, like to anything else.
				if (kind[goal] !== CHOICE || kind[i] === SOURCE) continue;
				// A price is paid whole, by one store.
				wants[k] = 0;
				flow[l] = 0;
				if (claimed[goal] || cap[l] <= 0) continue;
				if (available >= cap[l]) {
					claimed[goal] = 1;
					flow[l] = cap[l];
					available -= cap[l];
				}
			}
			let fit = 0;
			for (let k = 0; k < list.length && fit < 2; k++) if (wants[k] > 0 && mayFit(list[k])) fit++;
			const shares = shareOut(available, wants, t, x.shares[list.length], fit > 1);
			for (let k = 0; k < list.length; k++) if (kind[i] === SOURCE || kind[to[list[k]]] !== CHOICE) flow[list[k]] = shares[k];
		}

		const roomIn = (i: number): number => {
			if (kind[i] === CHANCE) {
				for (const l of outs[i]) if (s.wait[l] > (reuseRoom ? flow[l] : 0)) return 0;
				return Infinity;
			}
			if (kind[i] === CHOICE) return want[i];
			if (kind[i] === GOAL || kind[i] === EXIT) return ready[i] ? Infinity : 0;
			if (kind[i] !== STORE || net.kinds[i]) return Infinity;
			let leaving = 0;
			if (reuseRoom) for (const l of outs[i]) leaving += flow[l];
			return Math.max(0, net.limit[i] - s.have[i] + leaving);
		};
		const roomOn = (l: number): number => {
			const i = to[l];
			const now = price(net, l, s.worked[i]);
			if (reuseRoom && works[i] && !timed(i)) return Math.max(0, price(net, l, s.worked[i] + 1) - (s.held[l] - now));
			return Math.max(0, now - s.held[l]);
		};

		// Steps first: one that cannot put everything down does not work this round. A choice and another step take
		// more than they still need, or a step that makes three could never fill up the last one of ten.
		let stopped = false;
		for (let i = 0; i < n; i++) {
			const list = ins[i];
			if (!list.length) continue;
			let room = roomIn(i);
			const some = room > 0 && room < Infinity;
			let steps = 0;
			for (let k = 0; k < list.length; k++) {
				const l = list[(t + k) % list.length];
				if (kind[from[l]] !== STEP || !works[from[l]]) continue;
				if (some && ++steps === 2) takeTurns(list.length);
				const fitsIn = (left: number) => (kind[i] === STEP ? roomOn(l) > 0 : kind[i] === CHOICE ? left > 0 : left >= net.amount[l]);
				if (fitsIn(room)) room -= net.amount[l];
				else {
					works[from[l]] = 0;
					stopped = true;
				}
			}
		}
		if (stopped) continue;

		// Then everything else shares the room that is left.
		let shrunk = false;
		const lower = (l: number, most: number) => {
			if (flow[l] <= most) return;
			cap[l] = most;
			shrunk = true;
		};
		for (let i = 0; i < n; i++) {
			const list = ins[i];
			if (!list.length) continue;
			if (kind[i] === STEP) {
				for (const l of list) if (kind[from[l]] !== STEP) lower(l, roomOn(l));
				continue;
			}
			let room = roomIn(i);
			if (room === Infinity) continue;
			const wants = x.wants[list.length];
			let sum = 0;
			for (let k = 0; k < list.length; k++) {
				const l = list[k];
				const step = kind[from[l]] === STEP;
				if (step) room -= flow[l];
				wants[k] = step ? 0 : flow[l];
				sum += wants[k];
			}
			if (sum <= room) continue;
			const shares = shareOut(Math.max(0, room), wants, t, x.shares[list.length]);
			for (let k = 0; k < list.length; k++) if (kind[from[list[k]]] !== STEP) lower(list[k], shares[k]);
		}
		if (!shrunk) return true;
	}
	return false;
}

/**
 * After a round in which nothing moved: how many rounds nothing can move for sure. Passing over them
 * gives the same run as playing them.
 */
export function quietRounds(net: FlowNet, s: FlowState): number {
	const { speed } = scratchOf(net);
	const inCycle = s.round % net.cycle;
	if (s.still < s.turns || (inCycle === 0 && net.cycle > 1)) return 0;
	// Something opens or closes right now.
	if (net.day > 1 && s.round > 0 && net.until[(s.round - 1) % net.day] === 1) return 0;
	if (readRules(net, s, speed)) return 0;
	let quiet = Math.min(net.cycle > 1 ? net.cycle - inCycle : Infinity, net.day > 1 ? net.until[s.round % net.day] : Infinity);
	for (let i = 0; i < net.parts.length; i++) {
		if (speed[i] <= 0) continue;
		let left = 0;
		if (net.kind[i] === SOURCE) {
			// Closed. When it opens is one of the edges of the day.
			if (!isOpen(net, i, s.round)) continue;
			left = s.need[i] - s.clock[i];
		} else if (net.kind[i] === STEP && s.job[i] > 0) {
			if (s.job[i] === STUCK) continue;
			left = s.job[i];
		} else {
			if (s.clock[i] >= 100) continue;
			left = 100 - s.clock[i];
		}
		quiet = Math.min(quiet, Math.ceil(left / speed[i]) - 1);
		if (quiet <= 0) return 0;
	}
	return quiet;
}

export function passOver(net: FlowNet, s: FlowState, rounds: number): void {
	const { speed } = scratchOf(net);
	const { round } = s;
	readRules(net, s, speed);
	for (let i = 0; i < net.parts.length; i++) {
		if (net.kind[i] === SOURCE) {
			if (speed[i] <= 0) continue;
			if (isOpen(net, i, round)) s.clock[i] += rounds * speed[i];
			else if (!hasHours(net, i, round)) waitClosed(net, s, i, rounds, speed[i]);
			continue;
		}
		s.clock[i] = Math.min(100, s.clock[i] + rounds * speed[i]);
		if (s.job[i] > STUCK) s.job[i] -= rounds * speed[i];
		s.grew[i] = 0;
	}
	s.moved.fill(0);
	s.lost.fill(0);
	s.round += rounds;
}

export const pilingUp = (net: FlowNet, state: FlowState): string[] => net.parts.filter((_, i) => state.grew[i] >= PILING_ROUNDS).map((part) => part.id);

/** Parts from which nothing can ever reach a goal or an exit. */
export function leadsNowhere(doc: Pick<FlowDoc, 'parts' | 'links'>): Set<string> {
	const byId = new Map(doc.parts.map((part) => [part.id, part]));
	const into = new Map<string, string[]>();
	for (const link of doc.links) {
		const from = byId.get(link.from);
		const to = byId.get(link.to);
		if (link.remark || !from || !to || !canGiveTo(from, to)) continue;
		(into.get(link.to) ?? into.set(link.to, []).get(link.to)!).push(link.from);
	}
	const open = doc.parts.filter((part) => part.kind === 'goal' || part.kind === 'exit').map((part) => part.id);
	const reaches = new Set(open);
	while (open.length) {
		for (const id of into.get(open.pop()!) ?? []) {
			if (reaches.has(id)) continue;
			reaches.add(id);
			open.push(id);
		}
	}
	return new Set(doc.parts.filter((part) => part.kind !== 'rule' && !reaches.has(part.id)).map((part) => part.id));
}
