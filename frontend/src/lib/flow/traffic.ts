import type { Routed } from './layout';
import { countAt, type FlowTape } from './tape';
import type { Token } from './signs';

// ---------------------------------------------------------------------------
// The things on their way along the lines. The run itself is long decided; this
// only shows it, in an order the eye can follow: what falls out of a chance
// sets off when the thing that went in has arrived. Until something lands it is
// not counted, so a number never knows more than the picture.
// ---------------------------------------------------------------------------

/** Seconds along a line. */
const TRAVEL = 0.62;
/** Seconds between two that set off together. */
const APART = 0.1;
const MOST = 60;

export interface Flyer {
	el: SVGPathElement;
	points: number[];
	from: number;
	to: number;
	start: number;
	end: number;
	/** What its landing adds to the number, and what its leaving takes away. */
	brings: number;
	takes: number;
	away: boolean;
	lost: boolean;
}

export class Traffic {
	clock = 0;
	#flyers: Flyer[] = [];
	#pool: SVGPathElement[] = [];
	#landing: Float64Array;
	/** By part: on its way there, and not off yet. */
	#coming: Float64Array;
	#waiting: Float64Array;

	constructor(
		private tape: FlowTape,
		private wires: (Routed | undefined)[],
		private tokens: Token[],
		private paths: Record<Token, string>,
		private layer: SVGGElement,
		private landed: (part: number, token: Token) => void
	) {
		const n = tape.net.parts.length;
		this.#landing = new Float64Array(n);
		this.#coming = new Float64Array(n);
		this.#waiting = new Float64Array(n);
	}

	/** The number to show at a part right now. */
	shown(frame: number, part: number): number {
		return Math.max(0, Math.round(countAt(this.tape, frame, part) - this.#coming[part] + this.#waiting[part]));
	}

	launch(frame: number): void {
		const { net } = this.tape;
		for (let e = this.tape.from[frame]; e < this.tape.from[frame + 1]; e++) {
			const l = this.tape.what[e];
			if (l < 0) {
				this.#fizzle(-1 - l);
				continue;
			}
			const line = this.wires[l];
			if (!line || line.points.length < 4 || this.#flyers.length >= MOST) continue;
			const from = net.from[l];
			const to = net.to[l];
			const many = this.tape.many[e];
			// As many as the line has room for, one behind the other.
			const pieces = Math.min(5, many, Math.max(1, Math.floor(line.length / 16)));
			const kind = net.parts[to].kind;
			// A collection only grows by what is new in it, a goal by what was bought.
			let brings = kind === 'store' && !net.kinds[to] ? many : kind === 'exit' ? many : 0;
			if (net.kinds[to] || kind === 'goal') brings = net.ins[to][0] === l || kind === 'goal' ? (net.parts[from].kind === 'choice' ? 1 : net.kinds[to] ? countAt(this.tape, frame, to) - countAt(this.tape, frame - 1, to) : many) : 0;
			const takes = net.parts[from].kind === 'store' && !net.kinds[from] ? many : 0;
			const start = Math.max(this.clock, Math.min(this.#landing[from], this.clock + 1.4));
			for (let k = 0; k < pieces; k++) {
				const part = (whole: number) => Math.floor(((k + 1) * whole) / pieces) - Math.floor((k * whole) / pieces);
				const flyer: Flyer = { el: this.#dot(this.tokens[l]), points: line.points, from, to, start: start + k * APART, end: start + k * APART + TRAVEL, brings: part(brings), takes: part(takes), away: false, lost: false };
				this.#flyers.push(flyer);
				this.#coming[to] += flyer.brings;
				this.#waiting[from] += flyer.takes;
				this.#landing[to] = Math.max(this.#landing[to], flyer.end);
			}
		}
	}

	/** Out of a chance with nothing: a small one that fades where it stands. */
	#fizzle(part: number): void {
		const line = this.wires[this.tape.net.outs[part]?.[0] ?? -1];
		if (!line || this.#flyers.length >= MOST) return;
		const start = Math.max(this.clock, Math.min(this.#landing[part], this.clock + 1.4));
		const [x, y] = this.middle(part);
		this.#flyers.push({ el: this.#dot('plain'), points: [x, y, x + 16, y + 26], from: part, to: part, start, end: start + 0.5, brings: 0, takes: 0, away: false, lost: true });
	}
	middle: (part: number) => [number, number] = () => [0, 0];

	/** Moves everything on. True when a number has to change. */
	advance(seconds: number): boolean {
		this.clock += seconds;
		let news = false;
		const left: Flyer[] = [];
		for (const flyer of this.#flyers) {
			if (this.clock < flyer.start) {
				left.push(flyer);
				continue;
			}
			if (!flyer.away) {
				flyer.away = true;
				flyer.el.style.display = '';
				if (flyer.takes) {
					this.#waiting[flyer.from] -= flyer.takes;
					news = true;
				}
			}
			const t = (this.clock - flyer.start) / (flyer.end - flyer.start);
			if (t >= 1) {
				this.#coming[flyer.to] -= flyer.brings;
				flyer.el.style.display = 'none';
				flyer.el.style.opacity = '';
				this.#pool.push(flyer.el);
				if (!flyer.lost) this.landed(flyer.to, flyer.el.dataset.token as Token);
				news = true;
				continue;
			}
			// Off quickly, in slowly.
			const eased = flyer.lost ? t : t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2;
			const at = eased * (flyer.points.length / 2 - 1);
			const i = Math.min(flyer.points.length / 2 - 2, Math.floor(at)) * 2;
			const f = at - i / 2;
			const x = flyer.points[i] + (flyer.points[i + 2] - flyer.points[i]) * f;
			const y = flyer.points[i + 1] + (flyer.points[i + 3] - flyer.points[i + 1]) * f;
			flyer.el.setAttribute('transform', `translate(${x.toFixed(1)} ${y.toFixed(1)})`);
			if (flyer.lost) flyer.el.style.opacity = String(1 - t);
			left.push(flyer);
		}
		this.#flyers = left;
		return news;
	}

	get busy(): boolean {
		return this.#flyers.length > 0;
	}

	clear(): void {
		for (const { el } of this.#flyers) {
			el.style.display = 'none';
			this.#pool.push(el);
		}
		this.#flyers = [];
		this.#coming.fill(0);
		this.#waiting.fill(0);
		this.#landing.fill(0);
	}
	remove(): void {
		this.clear();
		for (const el of this.#pool) el.remove();
		this.#pool = [];
	}

	#dot(token: Token): SVGPathElement {
		const el = this.#pool.pop() ?? this.layer.appendChild(document.createElementNS('http://www.w3.org/2000/svg', 'path'));
		if (el.dataset.token !== token) {
			el.dataset.token = token;
			el.setAttribute('d', this.paths[token]);
			el.setAttribute('class', `tok tok--${token}`);
		}
		el.style.display = 'none';
		return el;
	}
}
