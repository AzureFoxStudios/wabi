/**
 * callTiles.ts: how the pictures of a call share the room there is. People, screens, what this person picked and the
 * size of the room go in, rectangles come out. They fill the room and never overlap. No browser and no clock in here:
 * the same input always gives the same answer.
 *
 * While nobody is picked, everybody has the place that comes from their seat. Whoever is picked grows where they are,
 * and the others make room: of all arrangements the one wins in which pictures are big enough, little is cropped and
 * nobody goes far from where they were a moment ago. Taking the last pick back brings everybody to their seats again.
 */

export type TileKind = 'camera' | 'screen' | 'person';

export interface CallTile {
	id: string;
	/** `person`: somebody without a picture. */
	kind: TileKind;
	/** Width by height of the picture, once that is known. */
	aspect?: number;
	/** This picture is never cropped, because this person asked for that. A screen never is. */
	whole?: boolean;
}

export interface TileRoom { width: number; height: number; gap?: number }
export interface TileRect { x: number; y: number; width: number; height: number }
export interface PlacedTile extends TileRect {
	id: string;
	/** 1 for the biggest, then 2 and 3; 0 for everybody else. Screens nobody chose between share a rank. */
	rank: number;
}
export interface TileArrangement {
	room: Required<TileRoom>;
	tiles: PlacedTile[];
	/** There is no room left for these: one last tile stands for all of them. */
	more: { ids: string[]; rect: TileRect } | null;
}

/** So many picked tiles are bigger than the rest. Who was picked before them is one of the rest again. */
export const PICKED_AT_MOST = 3;

/** A click: this one is the biggest now, and the one before is second. A click on the biggest takes it back. */
export function pickTile(picked: readonly string[], id: string): string[] {
	return picked[0] === id ? picked.slice(1) : [id, ...picked.filter((one) => one !== id)].slice(0, PICKED_AT_MOST);
}

const CAMERA = 16 / 9;
/**
 * Of a picture at least this much is seen: what would be cropped beyond it stays, and the tile is empty at its edges. A
 * face is in the middle, so the sides may go; its top and bottom may not. In a wide picture it is more than half as high
 * as the picture, and soon hair and chin are gone. Held upright there is much above it and below.
 */
const KEEPS_WIDTH = 0.5;
const KEEPS_HEIGHT = 0.7;
const KEEPS_HEIGHT_UPRIGHT = 0.62;
/** While nobody was picked that is so much worse than anything else that an arrangement in which every face is whole wins whenever there is one. */
const TOO_MUCH = 80;
/** Each picked tile has this many times the room of the next one, and the last of them of somebody who is not picked. */
const STEP = 2;
/** The picked ones together get this much of the room, however many others there are. */
const PICKED_SHARE = [0, 0.55, 0.72, 0.8];
const SCREENS_SHARE = [0, 0.72, 0.8, 0.84];
/** Somebody without a picture needs less room, and all of them together get no more than this when there are pictures. */
const PERSON = 0.5;
const PERSONS_SHARE = 0.3;
/** Smaller than this nobody is recognised. */
const LEAST_WIDTH = 72;
const LEAST_HEIGHT = 56;
/** People read in rows. So columns have to be this much better for each tile. */
const COLUMNS = 0.08;
/** The biggest is tried as much smaller or bigger than it should be, for a better shape. */
const SIZES = [0.25, 0.4, 0.55, 0.7, 0.85, 1, 1.15, 1.35, 1.6, 2];
/** How much it counts that somebody stays where they are. */
const STAYS = 3;
/** With more than this it looks at fewer arrangements: they differ less, and there are many more of them. */
const MANY = 12;
const MORE = '\u0000more';

interface Item {
	id: string;
	kind: TileKind;
	aspect: number;
	whole: boolean;
	rank: number;
	weight: number;
	/** The room it should get, in square pixels, and how much it counts that it does. */
	wants: number;
	care: number;
	/** Nobody was picked, so it matters most that everybody is seen well. Next to somebody who was, the sizes and short ways go first. */
	even: boolean;
	/** Where its middle was before this change; null for somebody new. */
	was: { x: number; y: number } | null;
}
interface Plan { cost: number; rects: TileRect[] }

const sum = (numbers: number[]): number => numbers.reduce((total, one) => total + one, 0);
const keepsHeight = (aspect: number): number => (aspect < 1 ? KEEPS_HEIGHT_UPRIGHT : KEEPS_HEIGHT);
const order = (a: number, b: number): number => (a === b ? 0 : a < b ? -1 : 1);

/** The narrowest and the widest shape a tile can have and still be full of its picture. */
export function shapesOf(tile: Pick<CallTile, 'kind' | 'aspect' | 'whole'>): { narrowest: number; widest: number } {
	if (tile.kind === 'person') return { narrowest: 0.5, widest: 2.6 };
	const aspect = tile.aspect && tile.aspect > 0 ? tile.aspect : CAMERA;
	if (tile.kind === 'screen' || tile.whole) return { narrowest: aspect, widest: aspect };
	return { narrowest: aspect * KEEPS_WIDTH, widest: aspect / keepsHeight(aspect) };
}

/** The part of a tile that its picture covers, from the tile's corner: all of it, unless too much would be cropped. */
export function pictureIn(tile: Pick<CallTile, 'kind' | 'aspect' | 'whole'>, rect: Pick<TileRect, 'width' | 'height'>): TileRect {
	const { narrowest, widest } = shapesOf(tile);
	const width = Math.min(rect.width, rect.height * widest), height = Math.min(rect.height, rect.width / narrowest);
	return { x: (rect.width - width) / 2, y: (rect.height - height) / 2, width, height };
}

/** The biggest first. Screens come to the top by themselves, but not past what this person picked. */
export function ranksOf(tiles: readonly CallTile[], picked: readonly string[]): Map<string, number> {
	const here = new Set(tiles.map(({ id }) => id));
	const ranks = new Map(picked.filter((id) => here.has(id)).slice(0, PICKED_AT_MOST).map((id, i) => [id, i + 1]));
	const next = ranks.size + 1;
	for (const { id, kind } of tiles) if (kind === 'screen' && !ranks.has(id)) ranks.set(id, next);
	return ranks;
}

function itemsOf(tiles: readonly CallTile[], ranks: Map<string, number>, even: boolean): Item[] {
	const items = tiles.map(({ id, kind, aspect, whole }): Item => ({
		id, kind, aspect: aspect && aspect > 0 ? aspect : CAMERA, whole: kind === 'screen' || Boolean(whole),
		rank: ranks.get(id) ?? 0, weight: 1, wants: 1, care: 1, even, was: null
	}));
	const plain = items.filter(({ rank }) => !rank), ranked = items.filter(({ rank }) => rank);
	const pictures = plain.filter(({ kind }) => kind !== 'person').length, persons = plain.length - pictures;
	const person = pictures ? Math.min(PERSON, (PERSONS_SHARE / (1 - PERSONS_SHARE)) * pictures / Math.max(1, persons)) : 1;
	for (const item of plain) if (item.kind === 'person') item.weight = person;
	if (!ranked.length) return items;

	const last = Math.max(...ranked.map(({ rank }) => rank));
	for (const item of ranked) item.weight = STEP ** (last - item.rank + 1);
	const first = ranked.reduce((best, item) => (item.rank < best.rank ? item : best));
	const shares = first.kind === 'screen' ? SCREENS_SHARE : PICKED_SHARE;
	const share = shares[Math.min(ranked.length, shares.length - 1)];
	const up = (share / (1 - share)) * sum(plain.map(({ weight }) => weight)) / sum(ranked.map(({ weight }) => weight));
	for (const item of ranked) item.weight *= Math.max(1, up);
	return items;
}

/** How bad this place is for this tile: too much of the picture gone, too small or too big, or far from where it was. */
function costOf(item: Item, { x, y, width, height }: TileRect, gap: number, across: number): number {
	const w = width - gap, h = height - gap;
	if (w < 8 || h < 8) return 1e6;
	const shape = w / h, seen = Math.min(shape / item.aspect, item.aspect / shape);
	let cost: number;
	if (item.kind === 'person') {
		const off = Math.max(0, 0.7 / shape - 1, shape / 2 - 1);
		cost = off * off * 2;
	} else if (item.whole) cost = (1 - seen) * 2;
	else {
		const sides = shape < item.aspect, free = sides ? 0.9 : 0.95;
		const keeps = sides ? KEEPS_WIDTH : item.even ? keepsHeight(item.aspect) : KEEPS_HEIGHT_UPRIGHT;
		const gone = Math.max(0, free - seen) / (free - keeps);
		cost = gone * gone + Math.max(0, keeps - seen) * (item.even && !sides ? TOO_MUCH : 8);
	}
	const size = Math.log2((w * h * (item.whole ? seen : 1)) / item.wants);
	// A click that hardly shows is worse than one that moves somebody.
	cost += size * size * (size > 0 ? 0.25 : item.rank ? 1.3 : 0.6);
	const least = item.kind === 'person' ? 0.7 : 0.9;
	const far = item.was ? Math.hypot(x + width / 2 - item.was.x, y + height / 2 - item.was.y) / across : 0;
	return item.care * cost + far * STAYS + 15 * (Math.max(0, (LEAST_WIDTH * least) / w - 1) + Math.max(0, (LEAST_HEIGHT * least) / h - 1));
}

/** Tries arrangements in one room. */
class Arranger {
	constructor(private readonly gap: number, private readonly across: number) {}

	/** In rows or in columns, in the order they come in. Nothing when all of it is worse than `limit`. */
	rows(items: Item[], area: TileRect, limit = Infinity): Plan {
		let best: Plan = { cost: items.length ? limit : 0, rects: [] };
		const count = items.length;
		if (!count) return best;
		const weights = items.map(({ weight }) => weight), total = sum(weights);
		for (const across of [true, false]) {
			const long = across ? area.width : area.height, deep = across ? area.height : area.width;
			const ideal = Math.sqrt((count * deep * (across ? CAMERA : 1 / CAMERA)) / long);
			for (let lines = Math.max(1, Math.floor(ideal) - 1); lines <= Math.min(count, Math.ceil(ideal) + 1); lines++) {
				for (const round of lines > 1 && lines < count ? [Math.floor, Math.ceil] : [Math.ceil]) {
					const ends = cut(weights, total, lines, round);
					if (!ends) continue;
					// Lines of the same depth, or as deep as what stands in them needs.
					for (const even of lines > 1 ? [true, false] : [true]) {
						const rects: TileRect[] = [];
						let cost = across ? 0 : count * COLUMNS, at = 0, from = 0;
						for (const end of ends) {
							const inLine = sum(weights.slice(from, end)), depth = even ? deep / lines : (deep * inLine) / total;
							let along = 0;
							for (let i = from; i < end && cost < best.cost; i++) {
								const length = (long * weights[i]) / inLine;
								const rect = across
									? { x: area.x + along, y: area.y + at, width: length, height: depth }
									: { x: area.x + at, y: area.y + along, width: depth, height: length };
								rects.push(rect);
								cost += costOf(items[i], rect, this.gap, this.across);
								along += length;
							}
							at += depth;
							from = end;
						}
						if (cost < best.cost) best = { cost, rects };
					}
				}
			}
		}
		return best.rects.length ? best : { cost: Infinity, rects: [] };
	}

	/** Those with a picture together, and those without beside or below them. */
	plain(items: Item[], area: TileRect): Plan {
		const persons = items.filter(({ kind }) => kind === 'person'), others = items.filter(({ kind }) => kind !== 'person');
		let best = this.rows(items, area);
		if (!persons.length || !others.length) return best;
		const weight = sum(persons.map((item) => item.weight)) / sum(items.map((item) => item.weight));
		for (const below of [true, false]) for (const size of [0.6, 0.8, 1, 1.3]) {
			const part = Math.min(0.6, weight * size), [first, second] = split(area, below, 1 - part);
			const a = this.rows(others, first), b = this.rows(persons, second);
			if (a.cost + b.cost < best.cost) best = { cost: a.cost + b.cost, rects: inOrder(items, [[others, a.rects], [persons, b.rects]]) };
		}
		return best;
	}

	/** The biggest where it is, and the others around it, each on the side they are on. */
	around(items: Item[], area: TileRect, tries: number): Plan {
		const ranked = items.filter(({ rank }) => rank);
		if (!ranked.length) return this.plain(items, area);
		const big = ranked.reduce((best, item) => (item.rank < best.rank ? item : best)), others = items.filter((item) => item !== big);
		const count = others.length;
		if (!count) return { cost: costOf(big, area, this.gap, this.across), rects: [area] };
		const down = [...others].sort(byRow), sizes = count > MANY ? SIZES.filter((_, i) => i % 2 === 0) : SIZES;
		const found: { cost: number; groups: Item[][]; areas: TileRect[]; rects: TileRect[] }[] = [];
		const together = (groups: Item[][], sides: TileRect[][], middle: TileRect) => inOrder(items, [...groups.map((group, i): [Item[], TileRect[]] => [group, sides[i]]), [[big], [middle]]]);
		for (const [top, left, right, bottom] of sidesFor(count)) {
			const between = down.slice(top, count - bottom).sort(byColumn);
			const groups = [down.slice(0, top), between.slice(0, left).sort(byRow), between.slice(between.length - right).sort(byRow), down.slice(count - bottom)];
			for (const rowsFirst of (top || bottom) && (left || right) ? [true, false] : [true]) for (const size of sizes) {
				// Two screens of the same rank get bigger and smaller together.
				const weights = groups.map((group) => sum(group.map(({ weight, rank }) => (rank === big.rank ? weight * size : weight))));
				const areas = frame(area, big.weight * size, weights, rowsFirst);
				let cost = costOf(big, areas[4], this.gap, this.across);
				const limit = found.length >= tries ? found[found.length - 1].cost : Infinity;
				const rects: TileRect[][] = [];
				for (let side = 0; side < 4 && cost < limit; side++) {
					const plan = this.rows(groups[side], areas[side], limit - cost);
					cost += plan.cost;
					rects.push(plan.rects);
				}
				if (cost >= limit) continue;
				const all = together(groups, rects, areas[4]);
				cost += outOfOrder(items, all);
				if (cost >= limit) continue;
				const at = found.findIndex((other) => other.cost > cost);
				found.splice(at < 0 ? found.length : at, 0, { cost, groups, areas, rects: all });
				if (found.length > tries) found.pop();
			}
		}
		let best: Plan = { cost: Infinity, rects: [] };
		for (const { cost, groups, areas, rects } of found) {
			if (cost < best.cost) best = { cost, rects };
			// A side may hold the second one: then it is arranged in the same way.
			const inner = groups.map((group, side) => this.around(group, areas[side], Math.max(1, tries >> 2)));
			const all = together(groups, inner.map((one) => one.rects), areas[4]);
			const costs = sum(inner.map((one) => one.cost)) + costOf(big, areas[4], this.gap, this.across) + outOfOrder(items, all);
			if (costs < best.cost) best = { cost: costs, rects: all };
		}
		return best;
	}
}

/** From top to bottom, or from left to right. Who was not there yet goes to the end. */
const byRow = (a: Item, b: Item): number => order(a.was?.y ?? Infinity, b.was?.y ?? Infinity) || order(a.was?.x ?? 0, b.was?.x ?? 0);
const byColumn = (a: Item, b: Item): number => order(a.was?.x ?? Infinity, b.was?.x ?? Infinity) || order(a.was?.y ?? 0, b.was?.y ?? 0);

/** Where each of so many lines ends, so that all hold about the same. */
function cut(weights: number[], total: number, lines: number, round: (n: number) => number): number[] | null {
	const ends: number[] = [];
	let so = 0, i = 0;
	for (let line = 1; line < lines; line++) {
		const until = (total * line) / lines;
		while (i < weights.length && so + weights[i] <= until + 1e-9) so += weights[i++];
		const end = i < weights.length && round((until - so) / weights[i] - 1e-9) ? i + 1 : i;
		if (end <= (ends[ends.length - 1] ?? 0) || weights.length - end < lines - line) return null;
		while (i < end) so += weights[i++];
		ends.push(end);
	}
	return [...ends, weights.length];
}

/** How many go above, left, right and below: on one side, on two, or on three when they are few. */
function sidesFor(count: number): number[][] {
	const sides: number[][] = [], step = count > MANY ? 2 : 1;
	for (let top = 0; top <= count; top += step) for (let left = 0; left <= count - top; left += step) for (let right = 0; right <= count - top - left; right++) {
		const one = [top, left, right, count - top - left - right], used = one.filter(Boolean).length;
		if (used <= 2 || (used === 3 && count <= 8)) sides.push(one);
	}
	return sides;
}

function split({ x, y, width, height }: TileRect, below: boolean, part: number): [TileRect, TileRect] {
	return below
		? [{ x, y, width, height: height * part }, { x, y: y + height * part, width, height: height * (1 - part) }]
		: [{ x, y, width: width * part, height }, { x: x + width * part, y, width: width * (1 - part), height }];
}

/** The areas above, left, right and below, and the one in the middle. Each is as big as its weight. */
function frame({ x, y, width, height }: TileRect, big: number, [t, l, r, b]: number[], rowsFirst: boolean): TileRect[] {
	const all = big + t + l + r + b;
	const high = rowsFirst ? all : big + t + b, wide = rowsFirst ? big + l + r : all;
	const above = (height * t) / high, below = (height * b) / high, before = (width * l) / wide, after = (width * r) / wide;
	const mid = { x: x + before, y: y + above, width: width - before - after, height: height - above - below };
	const row = rowsFirst ? { x, width } : { x: mid.x, width: mid.width }, column = rowsFirst ? { y: mid.y, height: mid.height } : { y, height };
	return [
		{ ...row, y, height: above }, { ...column, x, width: before }, { ...column, x: x + width - after, width: after },
		{ ...row, y: y + height - below, height: below }, mid
	];
}

function inOrder(items: Item[], groups: [Item[], TileRect[]][]): TileRect[] {
	const rects = new Map<Item, TileRect>();
	for (const [group, places] of groups) group.forEach((item, i) => rects.set(item, places[i]));
	return items.map((item) => rects.get(item)!);
}

/** A tile that was picked later has to look bigger than one picked before, and both bigger than the rest. */
function outOfOrder(items: Item[], rects: TileRect[]): number {
	const sizes = items.map((item, i) => ({ rank: item.rank || Infinity, size: rects[i].width * rects[i].height }));
	let cost = 0;
	for (const a of sizes) if (a.rank !== Infinity) for (const b of sizes) if (a.rank < b.rank) cost += Math.max(0, (b.size * 1.3) / a.size - 1) * 12;
	return cost;
}

/** A room that is too long or too high for what is in it gets shorter, and what is left over stays empty around it. */
function roomFor(tiles: readonly CallTile[], width: number, height: number, gap: number): TileRect {
	const shapes = tiles.map(shapesOf);
	const w = Math.min(width, sum(shapes.map(({ widest }) => height * widest)) + gap * (tiles.length - 1));
	const h = Math.min(height, sum(shapes.map(({ narrowest }) => width / narrowest)) + gap * (tiles.length - 1));
	return { x: (width - w) / 2, y: (height - h) / 2, width: w, height: h };
}

const bigShare = (tiles: readonly CallTile[], ranks: Map<string, number>): number =>
	ranks.size ? (tiles.find(({ id }) => ranks.get(id) === 1)?.kind === 'screen' ? SCREENS_SHARE : PICKED_SHARE)[Math.min(3, ranks.size)] : 0;

/** So many people without a picture who are not big can still be recognised, each on a tile of their own. */
export function personsAtMost(tiles: readonly CallTile[], picked: readonly string[], { width, height, gap = 8 }: TileRoom): number {
	const ranks = ranksOf(tiles, picked), share = tiles.some(({ id, kind }) => kind !== 'person' && !ranks.has(id)) ? PERSONS_SHARE : 1;
	return Math.max(1, Math.floor((width * height * (1 - bigShare(tiles, ranks)) * share) / ((LEAST_WIDTH + gap) * (LEAST_HEIGHT + gap))));
}

/**
 * `tiles` in the order of their seats: who came first sits first, and whoever has no picture comes after the pictures.
 * `picked`: what this person clicked, the last one first. `before`: what is on the screen now, so that it changes as
 * little as it can. Without it everybody comes from their seat.
 */
export function arrangeTiles(tiles: readonly CallTile[], picked: readonly string[], room: TileRoom, before?: TileArrangement | null): TileArrangement {
	const gap = room.gap ?? 8, width = Math.max(1, room.width), height = Math.max(1, room.height);
	const now = { width, height, gap };
	if (!tiles.length) return { room: now, tiles: [], more: null };
	const ranks = ranksOf(tiles, picked);
	let seated = [...tiles.filter(({ kind }) => kind !== 'person'), ...tiles.filter(({ kind }) => kind === 'person')];

	// Who finds no room any more stands behind one last tile, never somebody who is big.
	const big = bigShare(seated, ranks);
	const places = Math.max(1, Math.floor(Math.min(
		(width * height * (1 - big)) / ((LEAST_WIDTH + gap) * (LEAST_HEIGHT + gap)),
		Math.floor((width + gap) / (LEAST_WIDTH + gap)) * Math.max(1, Math.floor((height + gap) / (LEAST_HEIGHT + gap))) - ranks.size
	)));
	const rest = seated.filter(({ id }) => !ranks.has(id));
	const hidden = rest.length > places ? rest.slice(places - 1).map(({ id }) => id) : [];
	if (hidden.length) {
		const out = new Set(hidden);
		seated = [...seated.filter(({ id }) => !out.has(id)), { id: MORE, kind: 'person' }];
	}

	const inner = roomFor(seated, width, height, gap);
	const area = { ...inner, width: inner.width + gap, height: inner.height + gap };
	const arranger = new Arranger(gap, Math.hypot(area.width, area.height));
	const settle = (items: Item[], was: Map<string, { x: number; y: number }>): Item[] => {
		const total = sum(items.map(({ weight }) => weight));
		for (const item of items) {
			item.wants = (inner.width * inner.height * item.weight) / total;
			item.care = item.rank ? Math.sqrt(items.length) * (item.kind === 'screen' ? 2.5 : 1) : 1;
			item.was = was.get(item.id) ?? null;
		}
		return items;
	};
	const middles = (placed: { id: string; rect: TileRect }[], x = 1, y = 1) =>
		new Map(placed.map(({ id, rect }) => [id, { x: (rect.x + rect.width / 2) * x, y: (rect.y + rect.height / 2) * y }]));

	// Back from a pick everybody goes to their seat, wherever they have been meanwhile.
	const counts = before && (ranks.size || !before.tiles.some(({ rank }) => rank)) ? before : null;
	let was = counts
		? middles([...counts.tiles.map((tile) => ({ id: tile.id, rect: tile })), ...(counts.more ? [{ id: MORE, rect: counts.more.rect }] : [])], width / counts.room.width, height / counts.room.height)
		: new Map<string, { x: number; y: number }>();
	if (ranks.size && !counts) {
		// A shared screen has a seat like a camera: it is bigger only because it is a screen.
		const seats = settle(itemsOf(seated.map((tile) => (tile.kind === 'screen' ? { ...tile, kind: 'camera' as const } : tile)), new Map(), true), was);
		const plan = arranger.plain(seats, area);
		was = middles(seats.map(({ id }, i) => ({ id, rect: plan.rects[i] })));
	}
	const items = settle(itemsOf(seated, ranks, !seated.some(({ id }) => picked.includes(id))), was);
	const plan = arranger.around(items, area, items.length > MANY ? 4 : 8);

	const placed = items.map(({ id, rank }, i): PlacedTile => ({ id, rank, ...onPixels(plan.rects[i], gap) }));
	const more = placed.find(({ id }) => id === MORE);
	return {
		room: now,
		tiles: placed.filter(({ id }) => id !== MORE),
		more: more ? { ids: hidden, rect: { x: more.x, y: more.y, width: more.width, height: more.height } } : null
	};
}

/** Edges that two tiles share are rounded the same way, so the gap between them is the same everywhere. */
function onPixels({ x, y, width, height }: TileRect, gap: number): TileRect {
	const left = Math.round(x), top = Math.round(y);
	return { x: left, y: top, width: Math.max(0, Math.round(x + width) - gap - left), height: Math.max(0, Math.round(y + height) - gap - top) };
}
