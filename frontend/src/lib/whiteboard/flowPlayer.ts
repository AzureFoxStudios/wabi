import { writable, type Readable } from 'svelte/store';
import type { FlowMap } from './flowMap';
import { startFlow, step, type FlowState } from './flowSim';

// ---------------------------------------------------------------------------
// Playing a flow map, together. A run is never part of the board: no undo, no save.
//
// One person's app works the rounds out and sends every one whole; the others only show it. So
// they all see the same numbers, also when somebody changes the map meanwhile. Whoever pressed
// last has it: everybody who may draw can play, pause, step and reset.
// ---------------------------------------------------------------------------

export const FLOW_ROUND_MS = 1200;
export const FLOW_TRAVEL_MS = 800;
/** Nothing heard for this long: whoever ran it is gone, and it stands still. */
export const FLOW_SILENCE_MS = 5000;
/** A run that stands still is told again this often, for whoever opens the board meanwhile. The server does not say who does. */
export const FLOW_AGAIN_MS = 4000;
const AGAIN_TIMES = 150;
/** The server refuses a live event over 128 KB. */
const MAX_CHARS = 100_000;
const MAX_ENTRIES = 5000;
/** Turns are times in ms. One far beyond any clock would leave no higher one for the others. */
const MAX_TURN = 1e15;

type Counts = [string, number][];
interface FlowRun { round: number; playing: boolean; have: Counts; held: Counts; grew: Counts; moved: Counts }
export interface FlowRunMessage {
	op: 'flow:run';
	/** The highest one has the run. Each press takes a higher one than any that was seen. */
	turn: number;
	/** Whose app it is, for two presses at the same moment. */
	id: string;
	/** Nothing after a reset. */
	run: FlowRun | null;
	/** Put on by the server. */
	by?: string;
}

export interface FlowView {
	/** What the parts show now. Null before the first round and after a reset. */
	shown: FlowState | null;
	playing: boolean;
	/** Somebody else runs it; empty when this app does or nobody. */
	by: string;
	/** What is on its way since `at`, on the clock of `env.now`. */
	flight: { moved: ReadonlyMap<string, number>; at: number } | null;
}

export interface FlowPlayerEnv {
	map: () => FlowMap;
	/** Null while the others cannot be reached: then it runs only here. */
	send: ((message: FlowRunMessage) => void) | null;
	id: string;
	/** The person wants no movement: numbers change at once. */
	still?: () => boolean;
	now?: () => number;
	wallClock?: () => number;
	later?: (run: () => void, ms: number) => unknown;
	cancel?: (timer: unknown) => void;
}

export interface FlowPlayer extends Readable<FlowView> {
	play: () => void;
	pause: () => void;
	once: () => void;
	reset: () => void;
	receive: (message: unknown) => void;
	/** Nothing is left of the map. */
	forget: () => void;
	destroy: () => void;
}

const REST: FlowView = { shown: null, playing: false, by: '', flight: null };
const whole = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;

function readCounts(raw: unknown): Map<string, number> | null {
	if (!Array.isArray(raw) || raw.length > MAX_ENTRIES) return null;
	const counts = new Map<string, number>();
	for (const one of raw) {
		if (!Array.isArray(one) || typeof one[0] !== 'string' || !whole(one[1])) return null;
		counts.set(one[0], one[1]);
	}
	return counts;
}

/** What another app sent, or null when it makes no sense. */
export function readFlowRun(raw: unknown): { turn: number; id: string; by: string; playing: boolean; state: FlowState | null } | null {
	const message = raw as Partial<FlowRunMessage> | null;
	if (!message || message.op !== 'flow:run' || !whole(message.turn) || message.turn > MAX_TURN || typeof message.id !== 'string' || !message.id || message.id.length > 64) return null;
	const by = typeof message.by === 'string' ? message.by.slice(0, 80) : '';
	const about = { turn: message.turn, id: message.id, by };
	if (message.run === null) return { ...about, playing: false, state: null };
	const run = message.run as Partial<FlowRun> | undefined;
	if (!run || typeof run !== 'object' || !whole(run.round)) return null;
	const have = readCounts(run.have);
	const held = readCounts(run.held);
	const grew = readCounts(run.grew);
	const moved = readCounts(run.moved);
	if (!have || !held || !grew || !moved) return null;
	return { ...about, playing: run.playing === true, state: { round: run.round, have, held, grew, moved } };
}

export function createFlowPlayer(env: FlowPlayerEnv): FlowPlayer {
	const now = env.now ?? (() => performance.now());
	const wallClock = env.wallClock ?? Date.now;
	const later = env.later ?? ((run: () => void, ms: number) => setTimeout(run, ms));
	const cancel = env.cancel ?? ((timer: unknown) => clearTimeout(timer as ReturnType<typeof setTimeout>));

	let view = REST;
	const store = writable(view);
	const show = (next: Partial<FlowView>) => store.set((view = { ...view, ...next }));

	/** The run after the last round, which may still be on its way on screen. */
	let state: FlowState | null = null;
	let turn = 0;
	let holder = '';
	let heardAt = -Infinity;
	let nextRound: unknown = null;
	let landing: unknown = null;
	let silence: unknown = null;
	const mine = () => holder === env.id;

	function stopTimers(): void {
		for (const timer of [nextRound, silence]) if (timer !== null) cancel(timer);
		nextRound = silence = null;
	}

	function land(): void {
		if (landing !== null) cancel(landing);
		landing = null;
		if (view.flight || view.shown !== state) show({ shown: state, flight: null });
	}

	/** Goes to `next`: the dots travel first, and the numbers change when they are there. */
	function advance(next: FlowState): void {
		land();
		const before = state;
		state = next;
		if (env.still?.() || !next.moved.size) return show({ shown: next, flight: null });
		show({ shown: before ?? startFlow(env.map()), flight: { moved: next.moved, at: now() } });
		landing = later(() => { landing = null; land(); }, FLOW_TRAVEL_MS);
	}

	function tell(): void {
		if (!env.send) return;
		const message: FlowRunMessage = {
			op: 'flow:run', turn, id: env.id,
			run: state && { round: state.round, playing: view.playing, have: [...state.have], held: [...state.held], grew: [...state.grew], moved: [...state.moved] }
		};
		// Too large for the server: then it runs only here.
		if (JSON.stringify(message).length <= MAX_CHARS) env.send(message);
	}

	function standStill(times = AGAIN_TIMES): void {
		tell();
		if (state && times > 0) nextRound = later(() => standStill(times - 1), FLOW_AGAIN_MS);
	}

	function take(): void {
		stopTimers();
		turn = Math.max(wallClock(), turn + 1);
		holder = env.id;
		if (view.by) show({ by: '' });
	}

	function round(): void {
		advance(step(env.map(), state ?? startFlow(env.map())));
	}

	function goOn(): void {
		round();
		tell();
		nextRound = later(goOn, FLOW_ROUND_MS);
	}

	return {
		subscribe: store.subscribe,
		play() {
			if (view.playing && mine()) return;
			take();
			show({ playing: true });
			goOn();
		},
		pause() {
			if (!view.playing) return;
			take();
			show({ playing: false });
			standStill();
		},
		once() {
			take();
			show({ playing: false });
			round();
			standStill();
		},
		reset() {
			take();
			state = null;
			show({ playing: false });
			land();
			tell();
		},
		receive(raw) {
			const message = readFlowRun(raw);
			if (!message || message.id === env.id) return;
			const newer = message.turn > turn || (message.turn === turn && message.id >= holder);
			// A clock that runs ahead must not lock the others out for good.
			const alone = !(mine() && view.playing) && now() - heardAt > FLOW_SILENCE_MS;
			if (!newer && !alone) return;
			stopTimers();
			const joined = !state;
			turn = message.turn;
			holder = message.id;
			heardAt = now();
			show({ playing: message.playing, by: message.state ? message.by : '' });
			if (message.state && message.state.round > (state?.round ?? 0) && !(joined && !message.playing)) advance(message.state);
			else {
				state = message.state;
				land();
			}
			if (message.playing) silence = later(() => { silence = null; show({ playing: false }); }, FLOW_SILENCE_MS);
		},
		forget() {
			stopTimers();
			state = null;
			show({ playing: false, by: '' });
			land();
		},
		destroy() {
			stopTimers();
			if (landing !== null) cancel(landing);
			landing = null;
			if (mine() && view.playing) {
				show({ playing: false });
				tell();
			}
		}
	};
}
