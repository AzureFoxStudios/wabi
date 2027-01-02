// A line drawn by hand: from the points the pointer gave to what the board stores. Pure functions.

import type { Point } from './elementTypes';

/**
 * Map a normalized pressure value to a stroke width.
 *   width(p) = size * (minSize + (1 - minSize) * p)
 * Undefined pressure (legacy strokes, pressure-less input) renders full width.
 */
export function strokeWidthAt(pressure: number | undefined, size: number, minSize = 0.4): number {
	const p = typeof pressure === 'number' && Number.isFinite(pressure)
		? Math.max(0, Math.min(1, pressure))
		: 1;
	return size * (minSize + (1 - minSize) * p);
}

/**
 * Smooth a raw polyline of input points into a denser, rounded polyline using
 * centripetal Catmull-Rom interpolation. Sampled ~`segments` times per input
 * segment with a `tension` scaling on the tangents (0.5 default = soft rounding).
 * Pure function: same inputs always produce the same outputs.
 */
export function smoothStrokePoints(points: Point[], tension = 0.5, segments = 6): Point[] {
	if (points.length === 0) return [];
	if (points.length === 1) return [{ ...points[0] }];

	const alpha = 0.5; // centripetal
	const firstInput = points[0];
	const result: Point[] = [{
		...firstInput,
		pressure: typeof firstInput.pressure === 'number' ? firstInput.pressure : 1
	}];
	const seg = Math.max(1, Math.round(segments));

	for (let i = 0; i < points.length - 1; i++) {
		const p0 = points[Math.max(0, i - 1)];
		const p1 = points[i];
		const p2 = points[i + 1];
		const p3 = points[Math.min(points.length - 1, i + 2)];

		for (let j = 1; j <= seg; j++) {
			result.push(sampleCatmullRom(p0, p1, p2, p3, j / seg, alpha, tension));
		}
	}

	// Force the final point to be exact so the stroke ends precisely under the cursor.
	const lastInput = points[points.length - 1];
	result[result.length - 1] = {
		...lastInput,
		pressure: typeof lastInput.pressure === 'number'
			? lastInput.pressure
			: interpolatePressure(points[points.length - 2], lastInput, 1)
	};
	return result;
}

function distanceBetween(a: Point, b: Point): number {
	return Math.hypot(b.x - a.x, b.y - a.y);
}

function interpolatePressure(p1: Point, p2: Point, t: number): number {
	const a = typeof p1.pressure === 'number' ? p1.pressure : 1;
	const b = typeof p2.pressure === 'number' ? p2.pressure : 1;
	return a + (b - a) * t;
}

/**
 * Centripetal Catmull-Rom segment evaluated in Hermite form between p1 and p2,
 * using knot intervals derived from chord length (alpha = 0.5). `tension` scales
 * the tangent vectors: 0 = classic Catmull-Rom, 1 = zero tangents (straight).
 */
function sampleCatmullRom(p0: Point, p1: Point, p2: Point, p3: Point, t: number, alpha: number, tension: number): Point {
	const t0 = 0;
	const t1 = t0 + Math.pow(distanceBetween(p0, p1), alpha);
	const t2 = t1 + Math.pow(distanceBetween(p1, p2), alpha);
	const t3 = t2 + Math.pow(distanceBetween(p2, p3), alpha);

	const delta = t2 - t1;
	if (delta < 1e-9) return { ...p2, pressure: interpolatePressure(p1, p2, 1) };

	const invT2T0 = t2 - t0 || 1;
	const invT3T1 = t3 - t1 || 1;
	const scale = 1 - tension;

	// Tangent vectors at p1 and p2 (centripetal knot parameterization).
	const m1x = scale * ((p2.x - p0.x) / invT2T0);
	const m1y = scale * ((p2.y - p0.y) / invT2T0);
	const m2x = scale * ((p3.x - p1.x) / invT3T1);
	const m2y = scale * ((p3.y - p1.y) / invT3T1);

	// Cubic Hermite basis over [t1, t2].
	const t2_ = t * t;
	const t3_ = t2_ * t;
	const h00 = 2 * t3_ - 3 * t2_ + 1;
	const h10 = t3_ - 2 * t2_ + t;
	const h01 = -2 * t3_ + 3 * t2_;
	const h11 = t3_ - t2_;

	return {
		x: h00 * p1.x + h10 * delta * m1x + h01 * p2.x + h11 * delta * m2x,
		y: h00 * p1.y + h10 * delta * m1y + h01 * p2.y + h11 * delta * m2y,
		pressure: interpolatePressure(p1, p2, t)
	};
}

// ---------------------------------------------------------------------------
// What the board stores of a line
//
// Everybody on the board gets every line, live and again with each saved board, also over a bad connection. So it is
// stored with the fewest points and the shortest numbers that look the same. The form is the one it always had, and
// an older app draws it too: a line without pressure as one curve along its points, one with it as straight pieces.
// ---------------------------------------------------------------------------

/** What may be off at full size, in board units: the course of a line and how its corners are rounded. */
const COURSE = 0.2, CORNER = 0.25;
/** The width of a line that counts as the same everywhere, and the gap where two straight pieces meet at an angle. */
const EVEN = 0.2, GAP = 0.35;

/** How much finer something is stored that was drawn enlarged. */
const finer = (zoom: number): number => Math.max(1, zoom);
const roundTo = (parts: number) => (value: number): number => Math.round(value * parts) / parts;

/** Positions are stored as fine as can be seen where they were made. */
export const roundFor = (zoom = 1) => roundTo(zoom < 2 ? 10 : 100);
/** The finest that is stored: for what is sized or turned, again and again, and for the short pieces of a pen line. */
export const roundFine = roundTo(1000);

export interface StoredLine {
	points: Point[];
	strokeWidth: number;
}

/** How wide a line is when it is as wide everywhere, as one from a mouse or a finger is. */
function evenWidth(points: Point[], size: number, zoom = 1): number | null {
	let least = Infinity, most = 0;
	for (const { pressure } of points) {
		const width = strokeWidthAt(pressure, size);
		least = Math.min(least, width);
		most = Math.max(most, width);
	}
	return most - least > EVEN / finer(zoom) ? null : roundFine((least + most) / 2);
}

interface How {
	zoom?: number;
	/** Its edge is soft. How far that reaches comes from the width it was drawn with, which therefore stays. */
	soft?: boolean;
	/** It is on screen as straight pieces, although it is as wide everywhere. */
	pieces?: boolean;
}

export const isSoft = ({ hardness = 1 }: { hardness?: number }): boolean => hardness < 0.999;

/** Such a line says it once, in its width, and not at each point. */
export function evenLine(points: Point[], size: number, { zoom = 1, soft = false }: How = {}): StoredLine | null {
	const strokeWidth = evenWidth(points, size, zoom);
	return strokeWidth === null || (soft && strokeWidth !== size) ? null : { points: points.map(({ x, y }) => ({ x, y })), strokeWidth };
}

type Spot = { x: number; y: number; r: number };

function awayFrom(p: Spot, a: Spot, b: Spot): number {
	const dx = b.x - a.x, dy = b.y - a.y, dr = b.r - a.r, long = dx * dx + dy * dy + dr * dr;
	const t = long ? Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy + (p.r - a.r) * dr) / long)) : 0;
	return Math.hypot(p.x - a.x - t * dx, p.y - a.y - t * dy, p.r - a.r - t * dr);
}

/** The places in a line that are needed so that the others lie on it (Ramer, Douglas and Peucker). */
function neededFor(line: Spot[], off: number): Set<number> {
	const needed = new Set([0, line.length - 1]), parts = [[0, line.length - 1]];
	for (let part = parts.pop(); part; part = parts.pop()) {
		const [from, to] = part;
		let far = 0, at = 0;
		for (let i = from + 1; i < to; i++) {
			const away = awayFrom(line[i], line[from], line[to]);
			if (away > far) [far, at] = [away, i];
		}
		if (far <= off) continue;
		needed.add(at);
		parts.push([from, at], [at, to]);
	}
	return needed;
}

/** The two legs of a corner: how long they are, and how far they are from being one straight line (0 to 2). */
function legs(a: Spot, corner: Spot, b: Spot): { one: number; other: number; bend: number } {
	const ax = a.x - corner.x, ay = a.y - corner.y, bx = b.x - corner.x, by = b.y - corner.y;
	const one = Math.hypot(ax, ay), other = Math.hypot(bx, by);
	return { one, other, bend: one && other ? Math.hypot(ax / one + bx / other, ay / one + by / other) : 0 };
}

/** How far the curve stays off a corner. It goes from halfway before it, or from the start of the line, to halfway after it. */
function cutOff(before: number, after: number, bend: number): number {
	return before && after ? before * after * bend / (Math.sqrt(before) + Math.sqrt(after)) ** 2 : 0;
}

/** What the board stores of the line on screen. Not for one it has stored already: each time would take a little more off. */
export function storedLine(drawn: Point[], size: number, how: How = {}): StoredLine {
	const { zoom = 1, pieces = false } = how, even = evenLine(drawn, size, how), off = 1 / finer(zoom);
	const line = drawn.map(({ x, y, pressure }) => ({ x, y, r: even ? 0 : strokeWidthAt(pressure, size) / 2 }));
	// On a thin line a small difference in width is a large one.
	const thin = even ? 1 : Math.max(1, 4 / size), needed = neededFor(line.map(({ x, y, r }) => ({ x, y, r: r * thin })), COURSE * off), corners = new Set<number>();
	/** How far a curve that has points only here stays off the middle one. */
	const cut = (from: number, corner: number, to: number) => {
		const { one, other, bend } = legs(line[from], line[corner], line[to]);
		return cutOff(from ? one / 2 : one, other / 2, bend);
	};
	for (let before = 0; needed.size + corners.size > before; ) {
		before = needed.size + corners.size;
		const at = [...needed].sort((a, b) => a - b);
		for (let i = 1; i < at.length - 1; i++) {
			const [from, corner, to] = [at[i - 1], at[i], at[i + 1]], { bend } = legs(line[from], line[corner], line[to]);
			if (even ? corners.has(corner) || cut(from, corner, to) <= CORNER * off : line[corner].r * bend <= GAP * off) continue;
			// A point that is there twice is a corner, where there is one on screen. Any other bend takes the points
			// halfway to its neighbours, and with those right beside it it is as it was drawn.
			const sharp = pieces || cut(corner - 1, corner, corner + 1) <= CORNER * off;
			if (even && sharp && (bend > 1 || to - from === 2)) corners.add(corner);
			else needed.add((from + corner) >> 1).add((corner + to) >> 1);
		}
	}
	const round = even ? roundFor(zoom) : roundFine, points: Point[] = [], most = even ? 2 : 1;
	const same = (a: Point, b: Point) => a.x === b.x && a.y === b.y;
	for (const at of [...needed, ...corners].sort((a, b) => a - b)) {
		const { x, y, pressure } = drawn[at], point: Point = { x: round(x), y: round(y) };
		if (points.length >= most && points.slice(-most).every((one) => same(one, point))) continue;
		if (!even) point.pressure = roundTo(100)(pressure ?? 1);
		points.push(point);
	}
	return { points: points.every((one) => same(one, points[0])) ? points.slice(0, 1) : points, strokeWidth: even ? even.strokeWidth : size };
}

/**
 * Whether an older app stored this line: every point, with a pressure that has all its digits, or with one that is the
 * same everywhere and places that have them. Places alone say nothing, for an older app also moves the lines of a newer one.
 */
function isWhole(points: Point[]): boolean {
	const pressures = points.flatMap(({ pressure }) => typeof pressure === 'number' ? [pressure] : []);
	if (pressures.some((one) => one !== roundTo(100)(one))) return true;
	return pressures.length > 0 && pressures.every((one) => one === pressures[0]) && points.some(({ x, y }) => x !== roundFine(x) || y !== roundFine(y));
}

/**
 * A stroke whose points all go somewhere else, because somebody moves, sizes, turns or copies it. One that an older app
 * stored becomes small on this occasion. At which zoom it was drawn is not known, so it stays finer than it would have
 * to at full size.
 */
export function placeLine({ points, strokeWidth, hardness }: StoredLine & { hardness?: number }): (place: (point: Point) => { x: number; y: number }) => Partial<StoredLine> {
	// One without a width is drawn as wide as this.
	const line = isWhole(points) ? storedLine(points, strokeWidth || 1, { zoom: 2, pieces: true, soft: isSoft({ hardness }) }) : { points, strokeWidth };
	return (place) => ({
		points: line.points.map((point) => {
			const { x, y } = place(point);
			return { ...point, x: roundFine(x), y: roundFine(y) };
		}),
		...(line.strokeWidth !== strokeWidth && { strokeWidth: line.strokeWidth })
	});
}
