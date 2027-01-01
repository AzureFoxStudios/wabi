// Handwriting for the tests: letters the way somebody writes them, as a mouse, a pen or a finger reports it. Always
// the same for the same seed.

type At = [x: number, y: number];
export interface Sample { x: number; y: number; pressure: number }
export type Device = 'mouse' | 'pen' | 'finger';

/** A small letter is one high: it reaches from 0 down to 1. Each line is written without lifting the pen. */
const LETTERS: Record<string, At[][]> = {
	a: [[[0.85, 0.15], [0.5, 0], [0.1, 0.35], [0.15, 0.85], [0.5, 1], [0.85, 0.6], [0.88, 0.1], [0.9, 0.8], [1.1, 1]]],
	b: [[[0.1, -0.9], [0.1, 0.9], [0.2, 0.3], [0.55, 0], [0.9, 0.4], [0.7, 0.95], [0.1, 0.95]]],
	c: [[[0.85, 0.2], [0.5, 0], [0.1, 0.4], [0.2, 0.9], [0.6, 1], [0.9, 0.8]]],
	d: [[[0.85, 0.2], [0.4, 0], [0.1, 0.5], [0.4, 1], [0.8, 0.7], [0.9, -0.9], [0.9, 0.9], [1.1, 1]]],
	e: [[[0.1, 0.5], [0.85, 0.45], [0.6, 0], [0.15, 0.25], [0.15, 0.8], [0.55, 1], [0.95, 0.8]]],
	f: [[[0.8, -0.7], [0.5, -0.9], [0.35, -0.4], [0.35, 1]], [[0.05, 0.05], [0.7, 0]]],
	g: [[[0.85, 0.15], [0.4, 0], [0.1, 0.5], [0.45, 0.95], [0.85, 0.5], [0.9, 0.1], [0.85, 1.5], [0.45, 1.85], [0.05, 1.55]]],
	h: [[[0.1, -0.9], [0.1, 1], [0.15, 0.4], [0.5, 0], [0.85, 0.3], [0.85, 1]]],
	i: [[[0.3, 0.05], [0.3, 0.85], [0.5, 1]], [[0.3, -0.4]]],
	k: [[[0.1, -0.9], [0.1, 1]], [[0.75, 0.05], [0.15, 0.55], [0.8, 1]]],
	l: [[[0.3, -0.9], [0.28, 0.8], [0.5, 1]]],
	m: [[[0.05, 0.1], [0.1, 1], [0.2, 0.3], [0.45, 0], [0.6, 0.3], [0.6, 1], [0.7, 0.3], [0.95, 0], [1.1, 0.3], [1.1, 1]]],
	n: [[[0.1, 0.1], [0.1, 1], [0.2, 0.3], [0.55, 0], [0.85, 0.3], [0.85, 1]]],
	o: [[[0.5, 0], [0.1, 0.35], [0.2, 0.9], [0.6, 1], [0.9, 0.55], [0.75, 0.1], [0.45, 0]]],
	p: [[[0.1, 0.05], [0.1, 1.8], [0.12, 0.4], [0.5, 0], [0.9, 0.4], [0.6, 0.95], [0.12, 0.9]]],
	r: [[[0.1, 0.1], [0.1, 1], [0.2, 0.35], [0.5, 0.02], [0.8, 0.1]]],
	s: [[[0.8, 0.15], [0.45, 0], [0.2, 0.2], [0.55, 0.5], [0.8, 0.8], [0.45, 1], [0.1, 0.85]]],
	t: [[[0.35, -0.6], [0.33, 0.75], [0.6, 1], [0.8, 0.9]], [[0.05, -0.05], [0.7, -0.08]]],
	u: [[[0.1, 0], [0.12, 0.7], [0.4, 1], [0.75, 0.7], [0.85, 0], [0.85, 0.9], [1.05, 1]]],
	v: [[[0.05, 0], [0.45, 1], [0.85, 0]]],
	w: [[[0.05, 0], [0.3, 1], [0.55, 0.2], [0.8, 1], [1.1, 0]]],
	x: [[[0.1, 0], [0.85, 1]], [[0.85, 0], [0.1, 1]]],
	y: [[[0.1, 0], [0.15, 0.6], [0.45, 0.9], [0.85, 0.5], [0.85, 0], [0.8, 1.4], [0.4, 1.85], [0.05, 1.6]]]
};

function chanceFrom(seed: number): () => number {
	let now = seed * 7919 + 1;
	return () => (now = (now * 48271) % 2147483647) / 2147483647;
}

/** The way through these places, in steps of about a tenth of a pixel. */
function wayThrough(places: At[]): At[] {
	const way: At[] = [places[0]];
	for (let i = 0; i < places.length - 1; i++) {
		const [a, b, c, d] = [places[Math.max(0, i - 1)], places[i], places[i + 1], places[Math.min(places.length - 1, i + 2)]];
		const steps = Math.max(1, Math.ceil(Math.hypot(c[0] - b[0], c[1] - b[1]) * 10));
		for (let step = 1; step <= steps; step++) {
			const t = step / steps, at = (n: 0 | 1) => 0.5 * (2 * b[n] + (c[n] - a[n]) * t + (2 * a[n] - 5 * b[n] + 4 * c[n] - d[n]) * t * t + (3 * b[n] - a[n] - 3 * c[n] + d[n]) * t * t * t);
			way.push([at(0), at(1)]);
		}
	}
	return way;
}

/** What the device reports while somebody goes along these places: about 125 times a second, slower in the turns. */
export function goAlong(places: At[], device: Device, chance = chanceFrom(1)): Sample[] {
	const way = wayThrough(places), samples: Sample[] = [], wobble = chance() * 6;
	const report = ([x, y]: At, done: number) => samples.push(device === 'mouse'
		? { x: Math.round(x), y: Math.round(y), pressure: 1 }
		: { x: x + (chance() - 0.5) * 0.3, y: y + (chance() - 0.5) * 0.3, pressure: device === 'finger' ? 0.5 : Math.min(1, 0.15 + Math.sin(Math.min(1, done * 4, (1 - done) * 4 + 0.1) * Math.PI / 2) * (0.5 + 0.12 * Math.sin(done * 5 + wobble))) });
	report(way[0], 0);
	for (let at = 0; at < way.length - 1; ) {
		const [from, ahead, further] = [way[at], way[Math.min(way.length - 1, at + 20)], way[Math.min(way.length - 1, at + 40)]];
		const turn = Math.abs(Math.atan2((ahead[0] - from[0]) * (further[1] - ahead[1]) - (ahead[1] - from[1]) * (further[0] - ahead[0]), (ahead[0] - from[0]) * (further[0] - ahead[0]) + (ahead[1] - from[1]) * (further[1] - ahead[1])));
		at = Math.min(way.length - 1, at + Math.ceil((8 + 26 * chance()) / (1 + 2 * turn)));
		report(way[at], at / (way.length - 1));
	}
	return samples;
}

/** Lines of the pen for this text. `size` is the height of a small letter in pixels, `wide` where a new line begins. */
export function handwriting(text: string, device: Device, { size = 20, wide = 900, seed = 1 } = {}): Sample[][] {
	const chance = chanceFrom(seed), lines: Sample[][] = [];
	let left = 40, top = 60;
	for (const word of text.split(/\s+/)) {
		if (left + word.length * size > wide) [left, top] = [40, top + size * 3.4];
		for (const letter of word) {
			const high = size * (0.92 + 0.16 * chance()), slant = 0.12 + 0.1 * chance(), base = top + (chance() - 0.5) * size * 0.12;
			for (const places of LETTERS[letter] ?? []) {
				lines.push(goAlong(places.map(([x, y]): At => [left + (x - (y - 1) * slant) * high + (chance() - 0.5), base + y * high + (chance() - 0.5)]), device, chance));
			}
			left += size * (letter === 'i' || letter === 'l' ? 0.75 : letter === 'm' || letter === 'w' ? 1.4 : 1.15);
		}
		left += size * 0.8;
	}
	return lines;
}

/** 52 words, as somebody writes on half a page. */
export const NOTE = `we meet on the board at two and draw the plan of the house first the hall then the kitchen
	mark what is old with a cross and what we want new with a dot the rest can wait until the paint is dry
	ask ben for the exact size of the windows`;
