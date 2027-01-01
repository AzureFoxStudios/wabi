import { countAt, frameAt, recordRun, roundAt, secondsAt, type FlowTape } from './tape';
import { countUp, type FlowStats } from './stats';
import { playerOf } from './engine';
import type { FlowChoices, FlowDoc, FlowViewName } from './types';

// ---------------------------------------------------------------------------
// One map being looked at: the run, where in it we are, and what the reader
// turned. Every view gets this same object. Nothing here is saved or sent: a
// reader tries things out for themselves, and the map in the message stays as it is.
// ---------------------------------------------------------------------------

export const SPEEDS = [1, 3, 10] as const;

/** Only one map on the screen runs by itself, the one that came last, so three in a row don't make a fairground. */
let leader: FlowRun | null = null;
const waiting = new Set<FlowRun>();

export class FlowRun {
	readonly doc: FlowDoc;
	choices = $state.raw<FlowChoices>({});
	/** Seconds of watching since the start. */
	seconds = $state(0);
	speed = $state<number>(1);
	stats = $state.raw<FlowStats | null>(null);
	/** Compared players cost time, so they are only counted once somebody looks. */
	comparing = $state(false);
	#wanted = $state(true);
	#seen = $state(false);
	#leads = $state(false);
	#calm: boolean;
	/** Somebody pressed Play on this one: another that comes along does not take over. */
	#pressed = false;
	tape: FlowTape = $derived.by(() => recordRun(this.doc, this.choices));
	round: number = $derived(Math.min(this.tape.rounds, roundAt(this.tape.pace, this.seconds)));
	/** The same for clocks: the end of the last day is still that day, not the first moment of the next. */
	moment: number = $derived(this.tape.doc.cycle.rounds > 1 ? Math.min(this.tape.rounds - 0.001, this.round) : this.round);
	frame: number = $derived(frameAt(this.tape, this.round));
	player: string = $derived.by(() => playerOf(this.doc, this.choices)?.name ?? '');
	touched: boolean = $derived(Object.values(this.choices).some((value) => (typeof value === 'object' ? Object.keys(value).length > 0 : value !== undefined && value !== false)));
	playing: boolean = $derived(this.#wanted && this.#seen && this.#leads);
	#listeners = new Set<(seconds: number) => void>();

	constructor(doc: FlowDoc, calm: boolean) {
		this.doc = doc;
		this.#calm = calm;
		this.#wanted = !calm;
	}

	/** It runs, or would if it were on the screen. One that waits for another map to stop does not. */
	get going(): boolean {
		return this.#wanted && (this.#leads || !this.#seen);
	}
	get calm(): boolean {
		return this.#calm;
	}
	get end(): number {
		return secondsAt(this.tape.pace, this.tape.rounds);
	}

	toggle(): void {
		this.#pressed = this.#wanted = !this.going;
		if (this.#wanted) this.#lead();
	}
	pause(): void {
		this.#pressed = this.#wanted = false;
	}
	/** Is it on the screen? `first`: it is what somebody just opened, so it runs and the others wait. */
	see(seen: boolean, first = false): void {
		if (seen === this.#seen) return;
		this.#seen = seen;
		if (seen) {
			waiting.add(this);
			if (first || (this.#wanted && !(leader && leader.#pressed))) this.#lead();
		} else {
			waiting.delete(this);
			if (leader === this) {
				leader = null;
				this.#leads = false;
				const next = [...waiting].findLast((one) => one.#wanted);
				if (next) next.#lead();
			}
		}
	}
	#lead(): void {
		if (leader && leader !== this) leader.#leads = false;
		leader = this;
		this.#leads = true;
	}
	/** Runs until the returned function is called: one step per picture on the screen. */
	play(): () => void {
		let tick = 0;
		let last = 0;
		const step = (now: number) => {
			const passed = last ? Math.min(0.1, (now - last) / 1000) : 0;
			last = now;
			const next = this.seconds + passed * this.speed;
			this.seconds = next >= this.end ? 0 : next;
			for (const heard of this.#listeners) heard(passed);
			tick = requestAnimationFrame(step);
		};
		tick = requestAnimationFrame(step);
		return () => cancelAnimationFrame(tick);
	}
	/** Called after every step with the real seconds that went by. */
	listen(heard: (seconds: number) => void): () => void {
		this.#listeners.add(heard);
		return () => this.#listeners.delete(heard);
	}

	goTo(round: number): void {
		this.seconds = Math.min(this.end, Math.max(0, secondsAt(this.tape.pace, Math.max(0, round))));
	}

	/** Turns something, and stays at the same moment of the run. */
	choose(change: Partial<FlowChoices>): void {
		const { round } = this;
		this.choices = { ...this.choices, ...change };
		this.goTo(round);
	}
	turn(dial: string, value: number): void {
		this.choose({ dials: { ...this.choices.dials, [dial]: value } });
	}
	edit(key: string, value: number | undefined): void {
		const edits = { ...this.choices.edits };
		if (value === undefined) delete edits[key];
		else edits[key] = value;
		this.choose({ edits });
	}
	switchRule(id: string, on: boolean): void {
		const off = (this.choices.off ?? []).filter((one) => one !== id);
		this.choose({ off: on ? off : [...off, id] });
	}
	/** The map was changed while somebody watched: goes on where the last one was, as fast or as still, with what they turned as long as the map says the same about it. */
	follow(last: FlowRun): void {
		const same = <T>(of: (doc: FlowDoc) => T | undefined): boolean => {
			const now = of(this.doc);
			return now !== undefined && JSON.stringify(now) === JSON.stringify(of(last.doc));
		};
		const { dials = {}, edits = {}, off = [], player, ...rest } = last.choices;
		const kept = (key: string) => key.slice(0, key.lastIndexOf('.'));
		this.choices = {
			...rest,
			...(player && this.doc.players.some((one) => one.name === player) ? { player } : {}),
			dials: Object.fromEntries(Object.entries(dials).filter(([name]) => same((doc) => doc.dials.find((dial) => dial.name === name)))),
			edits: Object.fromEntries(Object.entries(edits).filter(([key]) => same((doc) => doc.parts.find((part) => part.id === kept(key)) ?? doc.links.find((link) => link.id === kept(key))))),
			off: off.filter((id) => same((doc) => doc.parts.find((part) => part.id === id)))
		};
		this.speed = last.speed;
		this.#wanted = last.#wanted;
		this.#pressed = last.#pressed;
		this.goTo(last.round);
	}
	putBack(): void {
		const { round } = this;
		this.choices = {};
		this.goTo(round);
	}

	/** Works out the averages in small bites. Returns how to stop. */
	count(): () => void {
		const { doc, choices, tape } = this;
		const players = this.comparing ? doc.players.map((player) => player.name) : [];
		if (!doc.numbers.length && !doc.chart) return () => {};
		const work = countUp(doc, choices, players, tape.rounds);
		let stopped = false;
		let shown = 0;
		const bite = () => {
			if (stopped) return;
			const more = work.more(7);
			const now = performance.now();
			if (!more || now - shown > 180) {
				shown = now;
				this.stats = work.stats();
			}
			if (more) setTimeout(bite, 8);
		};
		const start = setTimeout(bite, 120);
		return () => {
			stopped = true;
			clearTimeout(start);
		};
	}

	countOf(id: string): number {
		const i = this.tape.net.index.get(id);
		return i === undefined ? 0 : countAt(this.tape, this.frame, i);
	}
}

/** The views this map has something for, in the order they are shown. */
export function viewsOf(doc: FlowDoc): FlowViewName[] {
	const has: Record<FlowViewName, boolean> = {
		numbers: doc.numbers.length > 0,
		day: doc.rows.length > 0 || doc.players.length > 0,
		loop: !!doc.loop?.links.length,
		map: doc.links.length > 0,
		chart: !!doc.chart,
		compare: doc.players.length > 1 && doc.numbers.some((one) => !one.as)
	};
	const order: FlowViewName[] = doc.show ?? ['day', 'loop', 'numbers', 'map', 'chart', 'compare'];
	return order.filter((name) => has[name]);
}
