import type { PartKind } from './types';

// ---------------------------------------------------------------------------
// What the parts look like: one sign for each thing a part can do, drawn with a
// thin line and filled with the paper behind it. A triangle that points up gives,
// one that points down takes away, one with a line across it turns something into
// something else, a diamond decides, and a circle collects.
// ---------------------------------------------------------------------------

export const FORM_OF: Record<PartKind, Form> = { source: 'source', store: 'store', step: 'step', chance: 'diamond', choice: 'diamond', rule: 'box', exit: 'exit', goal: 'goal' };

/** Every kind of part has its own sign, and the sign alone says what the part does. The last two are for what a player does: a thing to do, and a fork in the way. */
export type Form = 'source' | 'store' | 'step' | 'diamond' | 'goal' | 'exit' | 'box' | 'round' | 'fork';
/** Where a step points: the way things run through it. */
export type Turn = 'down' | 'right' | 'up' | 'left';

export const HALF: Record<Form, [number, number]> = { source: [22, 20], store: [32, 32], step: [24, 20], diamond: [20, 20], goal: [30, 30], exit: [22, 20], box: [100, 25], round: [28, 28], fork: [24, 24] };
/** The same step lying on its side. */
const ASIDE: [number, number] = [18, 24];
export const halfOf = (form: Form, turn?: Turn): [number, number] => (turn === 'right' || turn === 'left' ? ASIDE : HALF[form]);
export const BIG = 48;

/** A tip is as long as it is wide. Its line ends inside it. */
export const TIP = { flow: 11.2, hint: 9.8, rule: 9.8 } as const;
export const INTO_TIP = 1.4;

export type Point = [number, number];
const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value));

/** The corners of a sign around 0,0. A round one has none. */
export function corners(form: Form, w: number, h: number, turn: Turn = 'down'): Point[] | null {
	switch (form) {
		case 'source':
			return [[0, -h], [w, h * 0.8], [-w, h * 0.8]];
		case 'exit':
			return [[-w, -h * 0.8], [w, -h * 0.8], [0, h]];
		case 'diamond':
		case 'fork':
			return [[0, -h], [w, 0], [0, h], [-w, 0]];
		case 'box':
			return [[-w, -h], [w, -h], [w, h], [-w, h]];
		case 'step': {
			// The line across it is a little longer than the sign is wide.
			if (turn === 'down' || turn === 'up') {
				const s = turn === 'down' ? 1 : -1;
				return [[-w / 1.2, -h * 0.8 * s], [w / 1.2, -h * 0.8 * s], [0, h * s]];
			}
			const s = turn === 'right' ? 1 : -1;
			return [[-w * s, -h / 1.2], [w * s, 0], [-w * s, h / 1.2]];
		}
		default:
			return null;
	}
}

const n = (value: number) => Math.round(value * 10) / 10;

/** The edge of a sign around 0,0. */
export function outline(form: Form, w: number, h: number, turn?: Turn): string {
	if (form === 'box') {
		const r = Math.min(6, h / 2);
		return `M${n(r - w)} ${n(-h)}H${n(w - r)}A${r} ${r} 0 0 1 ${n(w)} ${n(r - h)}V${n(h - r)}A${r} ${r} 0 0 1 ${n(w - r)} ${n(h)}H${n(r - w)}A${r} ${r} 0 0 1 ${n(-w)} ${n(h - r)}V${n(r - h)}A${r} ${r} 0 0 1 ${n(r - w)} ${n(-h)}Z`;
	}
	const points = corners(form, w, h, turn);
	return points ? `M${points.map(([x, y]) => `${n(x)} ${n(y)}`).join('L')}Z` : `M0 ${n(-h)}A${n(w)} ${n(h)} 0 0 1 0 ${n(h)}A${n(w)} ${n(h)} 0 0 1 0 ${n(-h)}Z`;
}

/** The line across a step. */
export function bar(w: number, h: number, turn: Turn = 'down'): string {
	if (turn === 'right' || turn === 'left') return `M0 ${n(-h)}V${n(h)}`;
	const y = n(turn === 'down' ? -h * 0.1 : h * 0.1);
	return `M${n(-w)} ${y}H${n(w)}`;
}

/** How far from the middle the edge of a sign is, in this direction. */
export function edge(form: Form, w: number, h: number, dx: number, dy: number, turn?: Turn): number {
	const long = Math.hypot(dx, dy) || 1;
	const ux = dx / long;
	const uy = dy / long;
	const points = corners(form, w, h, turn);
	if (!points) return (w * h) / Math.hypot(h * ux, w * uy);
	// What comes from the side ends at the line across a step, not inside it.
	if (form === 'step' && (turn === 'right' || turn === 'left')) {
		const [top, , foot] = points;
		points.splice(0, 3, top, [0, top[1] * 1.2], points[1], [0, foot[1] * 1.2], foot);
	}
	let far = 0;
	for (const [i, [ax, ay]] of points.entries()) {
		const [bx, by] = points[(i + 1) % points.length];
		// How far along the ray this side is met, and whether it is met between its two ends.
		const det = ux * (by - ay) - uy * (bx - ax);
		if (Math.abs(det) < 1e-9) continue;
		const t = (ax * (by - ay) - ay * (bx - ax)) / det;
		const u = (ax * uy - ay * ux) / det;
		if (t > 0 && u >= -1e-6 && u <= 1 + 1e-6) far = Math.max(far, t);
	}
	return far || Math.min(w, h);
}

/** A sign on its place: its middle, and half as wide and high as it is. */
export interface Standing {
	x: number;
	y: number;
	w: number;
	h: number;
	turn?: Turn;
}

/** Things go into a step through its flat side and come out at its tip. Every other sign takes them from anywhere. */
export function port(one: Standing, other: { x: number; y: number }, out: boolean): Point | null {
	if (!one.turn) return null;
	const across = one.turn === 'right' || one.turn === 'left';
	const dir = one.turn === 'down' || one.turn === 'right' ? 1 : -1;
	const ahead = (across ? other.x - one.x : other.y - one.y) * dir;
	const aside = across ? other.y - one.y : other.x - one.x;
	const [deep, wide] = across ? [one.w, one.h] : [one.h, one.w];
	if (out) return ahead > deep ? (across ? [one.x + deep * dir, one.y] : [one.x, one.y + deep * dir]) : null;
	if (-ahead < deep) return null;
	const shift = clamp(aside * 0.11, -wide * 0.92, wide * 0.92);
	const flat = deep * (across ? 1 : 0.8) * dir;
	return across ? [one.x - flat, one.y + shift] : [one.x + shift, one.y - flat];
}

/** Between a line and the sign it leaves or reaches. */
export const gapAt = (form: Form): number => (form === 'store' || form === 'goal' || form === 'round' ? 1.5 : form === 'box' ? 3 : 4.8);

/** What moves: each thing has its own colour and its own form, so it can be told apart without colour. */
export const TOKENS = ['dot', 'square', 'triangle', 'kite'] as const;
export type Token = (typeof TOKENS)[number] | 'plain';

export function tokenPath(token: Token, r = 6): string {
	const s = Math.round(r * 100) / 120;
	if (token === 'square') return `M${n(-s)} ${n(-s)}H${n(s)}V${n(s)}H${n(-s)}Z`;
	if (token === 'triangle') return `M0 ${n(-r)}L${n(r)} ${n(r * 0.75)}H${n(-r)}Z`;
	if (token === 'kite') return `M0 ${n(-r * 1.15)}L${n(r)} 0L0 ${n(r * 1.15)}L${n(-r)} 0Z`;
	const o = token === 'plain' ? r * 0.72 : r;
	return `M0 ${n(-o)}A${n(o)} ${n(o)} 0 0 1 0 ${n(o)}A${n(o)} ${n(o)} 0 0 1 0 ${n(-o)}Z`;
}
