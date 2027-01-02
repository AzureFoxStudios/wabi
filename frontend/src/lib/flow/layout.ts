// ---------------------------------------------------------------------------
// Where everything stands. A map fits any width: on a phone the columns move
// together and names break into more lines, but text is never made smaller than
// it can be read, and nothing hangs over the side.
//
// Nothing here knows about Svelte or the page. Text is measured by whoever asks.
// ---------------------------------------------------------------------------

/** Every kind of part has its own sign, and the sign alone says what the part does. The last two are for what a player does: a thing to do, and a fork in the way. */
export type Form = 'source' | 'store' | 'step' | 'diamond' | 'goal' | 'exit' | 'box' | 'round' | 'fork';
/** Where a step points: the way things run through it. */
export type Turn = 'down' | 'right' | 'up' | 'left';
export type TextStyle = 'name' | 'note' | 'wire';
export type SizeOf = (text: string, style: TextStyle, most: number) => { w: number; h: number };

export interface Shape {
	id: string;
	form: Form;
	/** Empty when the small words say it all. */
	name: string;
	/** The name is small and grey too, like everything that stands beside a sign. */
	quiet?: boolean;
	note?: string;
	/** Column and row, from 1. */
	at?: [number, number];
	/** The one everything is about: bigger, with its name inside when that fits. */
	big?: boolean;
}
export type WireKind = 'flow' | 'hint' | 'rule';
export interface Wire {
	id: string;
	from: string;
	to: string;
	kind: WireKind;
	label?: string;
}

export interface Rect {
	x: number;
	y: number;
	w: number;
	h: number;
}
export type LabelSide = 'below' | 'above' | 'right' | 'left' | 'inside';
export interface Placed {
	id: string;
	x: number;
	y: number;
	/** Half as wide and half as high as the shape. */
	w: number;
	h: number;
	turn?: Turn;
	label: Rect & { side: LabelSide };
}
export interface Routed {
	id: string;
	kind: WireKind;
	d: string;
	/** x, y, x, y ... at even steps, for whatever travels along it. */
	points: number[];
	length: number;
	/** Tip and direction of the arrow. */
	tip: { x: number; y: number; angle: number };
	label?: Rect & { align: 'start' | 'center' | 'end' };
}
export interface Layout {
	width: number;
	height: number;
	/** How big the shapes are, 1 on a wide page. */
	scale: number;
	direction: 'down' | 'right';
	shapes: Map<string, Placed>;
	wires: Routed[];
}

const HALF: Record<Form, [number, number]> = { source: [22, 20], store: [32, 32], step: [24, 20], diamond: [20, 20], goal: [30, 30], exit: [22, 20], box: [100, 25], round: [28, 28], fork: [24, 24] };
/** The same step lying on its side. */
const ASIDE: [number, number] = [18, 24];
const BIG = 48;
const PAD = 8;
/** Narrower than this and a column can't hold a word. */
const LEAST_COLUMN = 70;
const WIDEST_NAME = 156;
/** Words to the right of a sign break early and stay close to it. */
const WIDEST_ASIDE = 84;
/** How long a line is from sign to sign: straight down, to the side, and how much more when a dotted one runs in between. */
const DOWN = 43;
const SLANTED = 53;
const LANE = 29;
/** A tip is as long as it is wide. Its line ends inside it. */
export const TIP = { flow: 11.2, hint: 9.8, rule: 9.8 } as const;
const INTO_TIP = 1.4;
/** Between a name and the small words under it. */
export const BELOW_NAME = 2;

type Point = [number, number];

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

const clamp = (n: number, low: number, high: number) => Math.min(high, Math.max(low, n));
const mean = (list: readonly number[]) => list.reduce((sum, n) => sum + n, 0) / list.length;

export function layOut(shapes: readonly Shape[], wires: readonly Wire[], width: number, sizeOf: SizeOf): Layout {
	const known = new Set(shapes.map((shape) => shape.id));
	const used = wires.filter((wire) => known.has(wire.from) && known.has(wire.to) && wire.from !== wire.to);
	if (!shapes.length) return { width, height: 0, scale: 1, direction: 'down', shapes: new Map(), wires: [] };
	const grid = gridOf(shapes, used, width);
	const placed = { ...place(shapes, used, grid, width, sizeOf), width };
	const routed = route(shapes, used, placed, sizeOf);
	return trim({ ...placed, wires: routed });
}

// ---------------------------------------------------------------------------
// Rows
// ---------------------------------------------------------------------------

interface Grid {
	direction: 'down' | 'right';
	/** Who stands in which row (or column, when it runs to the right), in order. */
	rows: string[][];
	/** Column of each shape, when they were given. */
	columns: Map<string, number> | null;
	across: number;
}

function gridOf(shapes: readonly Shape[], wires: readonly Wire[], width: number): Grid {
	const placedBy = shapes.filter((shape) => shape.at);
	if (placedBy.length === shapes.length) {
		// A little to the right of the last column is still in it.
		const across = Math.max(1, ...shapes.map((shape) => Math.ceil(shape.at![0] - 0.25)));
		if (width / across >= LEAST_COLUMN) {
			const levels = [...new Set(shapes.map((shape) => shape.at![1]))].sort((a, b) => a - b);
			return {
				direction: 'down',
				rows: levels.map((level) => shapes.filter((shape) => shape.at![1] === level).sort((a, b) => a.at![0] - b.at![0]).map((shape) => shape.id)),
				columns: new Map(shapes.map((shape) => [shape.id, shape.at![0]])),
				across
			};
		}
	}

	const flows = wires.filter((wire) => wire.kind === 'flow');
	const ids = shapes.map((shape) => shape.id);
	const outs = new Map(ids.map((id) => [id, flows.filter((wire) => wire.from === id).map((wire) => wire.to)]));
	const ins = new Map(ids.map((id) => [id, flows.filter((wire) => wire.to === id).map((wire) => wire.from)]));
	const boxes = new Set(shapes.filter((shape) => shape.form === 'box').map((shape) => shape.id));

	// Ways that lead back in a circle do not count for who stands above whom.
	const back = new Set<string>();
	const seen = new Map<string, 1 | 2>();
	const walk = (start: string) => {
		const path: { id: string; next: number }[] = [{ id: start, next: 0 }];
		seen.set(start, 1);
		while (path.length) {
			const top = path[path.length - 1];
			const to = outs.get(top.id)![top.next++];
			if (to === undefined) {
				seen.set(top.id, 2);
				path.pop();
			} else if (seen.get(to) === 1) back.add(`${top.id}\n${to}`);
			else if (!seen.has(to)) {
				seen.set(to, 1);
				path.push({ id: to, next: 0 });
			}
		}
	};
	for (const id of ids) if (!ins.get(id)!.length) walk(id);
	for (const id of ids) if (!seen.has(id)) walk(id);
	const before = (id: string) => ins.get(id)!.filter((from) => !back.has(`${from}\n${id}`));
	const after = (id: string) => outs.get(id)!.filter((to) => !back.has(`${id}\n${to}`));

	const level = new Map<string, number>(ids.map((id) => [id, 0]));
	for (let pass = 0; pass < ids.length; pass++) {
		let moved = false;
		for (const id of ids) {
			const least = Math.max(0, ...before(id).map((from) => level.get(from)! + 1));
			if (least > level.get(id)!) {
				level.set(id, least);
				moved = true;
			}
		}
		if (!moved) break;
	}
	// What only feeds something further down moves next to it.
	for (const id of [...ids].sort((a, b) => level.get(b)! - level.get(a)!)) if (!before(id).length && after(id).length) level.set(id, Math.max(0, Math.min(...after(id).map((to) => level.get(to)! - 1))));
	// A rule stands beside what it looks at.
	for (const id of boxes) {
		const watched = wires.find((wire) => wire.to === id);
		if (watched) level.set(id, level.get(watched.from)!);
	}

	const deepest = Math.max(...level.values()) + 1;
	let rows: string[][] = Array.from({ length: deepest }, () => []);
	for (const id of ids) rows[level.get(id)!].push(id);
	rows = rows.filter((row) => row.length);

	const widest = Math.max(...rows.map((row) => row.length));
	const right = rows.length > 1 && widest <= 3 && width / rows.length >= 92;
	const near = new Map(ids.map((id) => [id, wires.filter((wire) => wire.from === id || wire.to === id).map((wire) => (wire.from === id ? wire.to : wire.from))]));
	untangle(rows, near, flows);
	for (const row of rows) row.sort((a, b) => Number(boxes.has(a)) - Number(boxes.has(b)));
	if (right) return { direction: 'right', rows, columns: null, across: rows.length };

	const most = Math.max(1, Math.floor(width / 84));
	const narrow: string[][] = [];
	for (const row of rows) {
		const pieces = Math.ceil(row.length / most);
		const each = Math.ceil(row.length / pieces);
		for (let i = 0; i < pieces; i++) narrow.push(row.slice(i * each, (i + 1) * each));
	}
	return { direction: 'down', rows: narrow, columns: null, across: Math.max(...narrow.map((row) => row.length)) };
}

/** Sorts every row so that as few lines as possible cross. */
function untangle(rows: string[][], near: Map<string, string[]>, wires: readonly Wire[]): void {
	const spot = new Map<string, number>();
	const note = () => rows.forEach((row) => row.forEach((id, i) => spot.set(id, (i + 0.5) / row.length)));
	const rowOf = new Map(rows.flatMap((row, r) => row.map((id) => [id, r] as const)));
	const crossings = () => {
		let sum = 0;
		for (let a = 0; a < wires.length; a++) {
			for (let b = a + 1; b < wires.length; b++) {
				const [p, q] = [wires[a], wires[b]];
				if (rowOf.get(p.from) !== rowOf.get(q.from) || rowOf.get(p.to) !== rowOf.get(q.to)) continue;
				if ((spot.get(p.from)! - spot.get(q.from)!) * (spot.get(p.to)! - spot.get(q.to)!) < 0) sum++;
			}
		}
		return sum;
	};
	note();
	let best = rows.map((row) => [...row]);
	let least = crossings();
	for (let pass = 0; pass < 12 && least > 0; pass++) {
		const order = pass % 2 ? [...rows.keys()].reverse() : [...rows.keys()];
		for (const r of order) {
			const pull = new Map(rows[r].map((id) => {
				const others = near.get(id)!.filter((other) => (pass % 2 ? rowOf.get(other)! > r : rowOf.get(other)! < r));
				return [id, others.length ? mean(others.map((other) => spot.get(other)!)) : spot.get(id)!];
			}));
			rows[r].sort((a, b) => pull.get(a)! - pull.get(b)!);
			rows[r].forEach((id, i) => spot.set(id, (i + 0.5) / rows[r].length));
		}
		const now = crossings();
		if (now < least) {
			least = now;
			best = rows.map((row) => [...row]);
		}
	}
	best.forEach((row, r) => (rows[r] = row));
}

/** As close as possible to where each wants to be, in order, and never closer together than `apart`. */
function spread(wishes: readonly number[], apart: readonly number[], low: number, high: number): number[] {
	const shift = [0];
	for (let i = 1; i < wishes.length; i++) shift.push(shift[i - 1] + apart[i - 1]);
	const groups: { sum: number; n: number }[] = [];
	wishes.forEach((wish, i) => {
		groups.push({ sum: wish - shift[i], n: 1 });
		while (groups.length > 1 && groups[groups.length - 2].sum / groups[groups.length - 2].n > groups[groups.length - 1].sum / groups[groups.length - 1].n) {
			const last = groups.pop()!;
			groups[groups.length - 1].sum += last.sum;
			groups[groups.length - 1].n += last.n;
		}
	});
	const top = Math.max(low, high - shift[shift.length - 1]);
	return groups.flatMap((group) => Array<number>(group.n).fill(clamp(group.sum / group.n, low, top))).map((n, i) => n + shift[i]);
}

// ---------------------------------------------------------------------------
// Places
// ---------------------------------------------------------------------------

type Places = Pick<Layout, 'height' | 'scale' | 'direction' | 'shapes'>;

function place(shapes: readonly Shape[], wires: readonly Wire[], grid: Grid, width: number, sizeOf: SizeOf): Places {
	const byId = new Map(shapes.map((shape) => [shape.id, shape]));
	const down = grid.direction === 'down';
	const dotted = wires.some((wire) => wire.kind !== 'flow');
	const pad = down && dotted ? 16 : PAD;
	const column = (width - 2 * pad) / grid.across;
	const scale = clamp(column / 140, 0.74, 1);
	const big = Math.min(BIG * scale, column < 110 ? column * 0.39 : Infinity);
	/** A box next to something leaves room for a line between the two, as long as its words fit. */
	const besideBox = (id: string): number => {
		const col = grid.columns?.get(id);
		const row = grid.rows.find((one) => one.includes(id)) ?? [];
		if (col === undefined) return Infinity;
		const room = row.filter((other) => other !== id).map((other) => Math.abs(grid.columns!.get(other)! - col) * column - (byId.get(other)!.big ? big : HALF[byId.get(other)!.form][0] * scale) - 34);
		return Math.max(84, 2 * Math.min(Infinity, ...room));
	};
	const rowOf = new Map(grid.rows.flatMap((row, r) => row.map((id) => [id, r] as const)));
	/** The way through a step: to what it makes, or away from what it takes. */
	const turnOf = (id: string): Turn => {
		const mine = rowOf.get(id)!;
		const spot = (other: string) => grid.columns?.get(other) ?? grid.rows[rowOf.get(other)!].indexOf(other);
		const outs = wires.filter((wire) => wire.kind === 'flow' && wire.from === id).map((wire) => wire.to);
		const ins = wires.filter((wire) => wire.kind === 'flow' && wire.to === id).map((wire) => wire.from);
		const rows = (others: string[], dir: number) => others.map((other) => Math.sign(rowOf.get(other)! - mine) * dir);
		const ahead = outs.length ? rows(outs, 1) : rows(ins, -1);
		if (ahead.includes(1) || !ahead.length) return down ? 'down' : 'right';
		if (ahead.includes(0)) {
			const [other, dir] = outs.length ? [outs.find((to) => rowOf.get(to) === mine)!, 1] : [ins.find((from) => rowOf.get(from) === mine)!, -1];
			const on = (spot(other) - spot(id)) * dir > 0;
			return down ? (on ? 'right' : 'left') : on ? 'down' : 'up';
		}
		return down ? 'up' : 'left';
	};
	const turns = new Map(shapes.filter((shape) => shape.form === 'step').map((shape) => [shape.id, turnOf(shape.id)]));
	const half = (shape: Shape): [number, number] => {
		if (shape.form === 'box') {
			const most = Math.min(200, column < 110 ? column - 4 : column * (down ? 1.25 : 1.05) - 8, besideBox(shape.id));
			const inner = labelSize(shape, most - 16, sizeOf);
			return [Math.min(most, Math.max(84, column < 130 ? inner.w + 16 : most)) / 2, Math.max(HALF.box[1] * scale, inner.h / 2 + 8)];
		}
		if (shape.big) return [big, big];
		const turn = turns.get(shape.id);
		const [w, h] = turn === 'right' || turn === 'left' ? ASIDE : HALF[shape.form];
		return [w * scale, h * scale];
	};
	const halves = new Map(shapes.map((shape) => [shape.id, half(shape)]));

	// Which side of a shape is free for its name.
	const touches = (id: string, dir: 1 | -1) =>
		wires.some((wire) => {
			if (wire.kind !== 'flow' || (wire.from !== id && wire.to !== id)) return false;
			const other = wire.from === id ? wire.to : wire.from;
			return Math.sign(rowOf.get(other)! - rowOf.get(id)!) === dir;
		});
	const level = (id: string) => wires.some((wire) => wire.kind === 'flow' && (wire.from === id || wire.to === id) && rowOf.get(wire.from) === rowOf.get(wire.to));
	const inside = (shape: Shape): boolean => {
		if (shape.form === 'box') return true;
		if (!shape.big) return false;
		const name = sizeOf(shape.name, 'note', 1000);
		return name.w <= big * 1.6 && name.h <= 20;
	};
	const sides = new Map<string, LabelSide>();
	for (const shape of shapes) if (inside(shape)) sides.set(shape.id, 'inside');
	const textOf = (id: string, widest: number) => labelSize(byId.get(id)!, widest, sizeOf);
	/** Where the words of this sign belong. Needs to know what stands left and right. */
	const sideOf = ({ id, form }: Shape): LabelSide => {
		if (form === 'source') return down && touches(id, -1) ? 'right' : 'above';
		if (!down) return 'below';
		if (form === 'round' || form === 'fork') return rowOf.get(id) === 0 ? 'above' : rowOf.get(id) === grid.rows.length - 1 ? 'below' : 'right';
		const turn = turns.get(id);
		if (form === 'diamond' || turn === 'down' || turn === 'up') return 'right';
		// Under it, unless a line on its way down runs through there.
		const deep = halves.get(id)![1] + 14;
		const wide = textOf(id, WIDEST_NAME).w / 2 + 5;
		const crossed = wires.some((wire) => {
			if (wire.kind !== 'flow' || (wire.from !== id && wire.to !== id)) return false;
			const other = wire.from === id ? wire.to : wire.from;
			const rows = rowOf.get(other)! - rowOf.get(id)!;
			return rows > 0 && (Math.abs(x.get(other)! - x.get(id)!) * deep) / (rows * 110 * scale) < wide;
		});
		return !crossed ? 'below' : touches(id, -1) ? 'right' : 'above';
	};

	const x = new Map<string, number>();
	const y = new Map<string, number>();
	const labels = new Map<string, { w: number; h: number }>();
	const most = new Map<string, number>();

	if (down) {
		if (grid.columns) for (const [id, col] of grid.columns) x.set(id, pad + (col - 0.5) * column);
		else {
			for (const row of grid.rows) row.forEach((id, i) => x.set(id, pad + ((i + 0.5) / row.length) * (width - 2 * pad)));
			const near = (id: string, dir: number) => wires.filter((wire) => wire.from === id || wire.to === id).map((wire) => (wire.from === id ? wire.to : wire.from)).filter((other) => Math.sign(rowOf.get(other)! - rowOf.get(id)!) === dir);
			const room = (id: string) => {
				const shape = byId.get(id)!;
				const [w] = halves.get(id)!;
				if (sides.get(id) === 'inside') return w;
				const aside = shape.form === 'diamond' || turns.get(id) === 'down';
				const text = textOf(id, Math.min(aside ? WIDEST_ASIDE : WIDEST_NAME, Math.max(LEAST_COLUMN - 6, column - 10)));
				return aside && w * 2 + 8 + text.w < column ? w + 4 + text.w / 2 : Math.max(w, text.w / 2);
			};
			for (let pass = 0; pass < 14; pass++) {
				const dir = pass % 2 ? 1 : -1;
				for (const row of pass % 2 ? [...grid.rows].reverse() : grid.rows) {
					const wishes = row.map((id) => {
						const others = near(id, dir);
						return others.length ? mean(others.map((other) => x.get(other)!)) : x.get(id)!;
					});
					const rooms = row.map(room);
					// Side by side with some air, where the page is wide enough for it.
					const air = Math.min(142, (width - 2 * pad) / grid.across);
					const fits = rooms.reduce((sum, r) => sum + 2 * r, 0) + 12 * (row.length - 1) <= width - 2 * pad;
					const apart = row.slice(1).map((_, i) => (fits ? Math.max(rooms[i] + rooms[i + 1] + 12, air) : (width - 2 * pad) / row.length));
					const edge = fits ? rooms : row.map(() => (width - 2 * pad) / row.length / 2);
					spread(wishes, apart, pad + edge[0], width - pad - edge[edge.length - 1]).forEach((at, i) => x.set(row[i], at));
				}
			}
			const from = Math.min(...[...byId.keys()].map((id) => x.get(id)! - room(id)));
			const to = Math.max(...[...byId.keys()].map((id) => x.get(id)! + room(id)));
			for (const id of byId.keys()) x.set(id, x.get(id)! + (width - from - to) / 2);
		}
		for (const shape of shapes) if (!sides.has(shape.id)) sides.set(shape.id, sideOf(shape));
		// Names may be as wide as the room to the next one in the row.
		for (const [r, row] of grid.rows.entries()) {
			row.forEach((id, i) => {
				const here = x.get(id)!;
				const left = i ? (here - x.get(row[i - 1])!) / 2 : here - 2;
				const right = i + 1 < row.length ? (x.get(row[i + 1])! - here) / 2 : width - here - 2;
				const side = sides.get(id)!;
				let room = Math.min(WIDEST_NAME, 2 * Math.min(left, right) - 6);
				if (side === 'right') {
					const free = (dir: 1 | -1) => {
						const next = row[i + dir];
						let far = Math.abs((next === undefined ? (dir > 0 ? width - 2 : 2) : x.get(next)! - dir * (halves.get(next)![0] + (sides.get(next) === 'right' ? 10 : 6))) - here);
						// A line on its way past this row is in the way too.
						for (const wire of wires) {
							const from = rowOf.get(wire.from)! - r;
							const to = rowOf.get(wire.to)! - r;
							if (wire.kind !== 'flow' || from * to >= 0) continue;
							const passes = (x.get(wire.from)! + ((x.get(wire.to)! - x.get(wire.from)!) * from) / (from - to) - here) * dir;
							if (passes > 0) far = Math.min(far, passes - 6);
						}
						return far - halves.get(id)![0] - 8;
					};
					const { form } = byId.get(id)!;
					const widest = form === 'diamond' || form === 'step' ? WIDEST_ASIDE : WIDEST_NAME;
					const words = Math.min(widest, Math.max(free(1), free(-1)));
					const need = Math.min(58, labelSize(byId.get(id)!, 58, sizeOf).w);
					// Not even room for a word beside it: under it then, and the line runs behind.
					if (words < need) sides.set(id, 'below');
					else {
						if (free(1) < need || (level(id) && free(-1) > free(1))) sides.set(id, 'left');
						room = Math.min(widest, free(sides.get(id) === 'left' ? -1 : 1));
					}
				}
				most.set(id, Math.max(52, room));
			});
		}
	} else {
		grid.rows.forEach((row, r) => row.forEach((id) => x.set(id, pad + (r + 0.5) * column)));
		for (const shape of shapes) if (!sides.has(shape.id)) sides.set(shape.id, sideOf(shape));
		for (const id of byId.keys()) most.set(id, Math.min(WIDEST_NAME, column - 8));
	}
	for (const shape of shapes) labels.set(shape.id, sides.get(shape.id) === 'inside' ? { w: 0, h: 0 } : labelSize(shape, most.get(shape.id)!, sizeOf));

	const reach = (id: string, dir: 'up' | 'down'): number => {
		const side = sides.get(id)!;
		const label = labels.get(id)!;
		const h = halves.get(id)![1];
		if ((dir === 'down' && side === 'below') || (dir === 'up' && side === 'above')) return h + OFF + 4 + label.h;
		if (side === 'left' || side === 'right') return Math.max(h, label.h / 2);
		return h;
	};
	let height = 0;
	if (down) {
		const air = clamp(scale, 0.86, 1);
		/** How far the sign itself goes up and down. */
		const ends = (id: string): [number, number] => {
			const ys = corners(byId.get(id)!.form, ...halves.get(id)!, turns.get(id))?.map(([, at]) => at);
			return ys ? [-Math.min(...ys), Math.max(...ys)] : [halves.get(id)![1], halves.get(id)![1]];
		};
		/** The room a sign and its words take, as if it stood at height 0. */
		const room = (id: string): (Rect & { words: boolean })[] => {
			const [w, h] = halves.get(id)!;
			const sign = { x: x.get(id)! - w, y: -h, w: 2 * w, h: 2 * h, words: false };
			return sides.get(id) === 'inside' ? [sign] : [sign, { ...labelRect(byId.get(id)!.form, x.get(id)!, 0, w, h, labels.get(id)!, sides.get(id)!, width), words: true }];
		};
		const rooms = new Map([...byId.keys()].map((id) => [id, room(id)]));
		const centres: number[] = [];
		grid.rows.forEach((row, r) => {
			/** A rule reaches this one from below, so its dotted line has to pass in between. */
			const reached = (id: string) => wires.some((wire) => wire.kind === 'rule' && wire.to === id && rowOf.get(wire.from)! >= r);
			let at = r ? centres[r - 1] + 40 * scale : Math.max(...row.map((id) => reach(id, 'up'))) + 4;
			for (const wire of wires) {
				if (wire.kind !== 'flow') continue;
				const [up, low] = rowOf.get(wire.from)! < rowOf.get(wire.to)! ? [wire.from, wire.to] : [wire.to, wire.from];
				if (rowOf.get(up) !== r - 1 || rowOf.get(low) !== r) continue;
				const straight = Math.abs(x.get(up)! - x.get(low)!) < 30;
				// Words on a line need a little more room.
				const words = wire.label ? sizeOf(wire.label, 'wire', Math.min(120, column - 6)).h + 24 : 0;
				// A slanted line leaves a round sign at its side and not at its foot.
				const foot = straight ? ends(up)[1] : Math.min(ends(up)[1], HALF.diamond[1] * scale);
				at = Math.max(at, centres[r - 1] + foot + Math.max((straight ? DOWN : SLANTED) * air + (reached(up) ? LANE * air : 0), words) + ends(low)[0]);
			}
			for (let q = 0; q < r; q++) for (const one of grid.rows[q].flatMap((id) => rooms.get(id)!)) for (const two of row.flatMap((id) => rooms.get(id)!)) {
				if (one.x < two.x + two.w + 6 && two.x < one.x + one.w + 6) at = Math.max(at, centres[q] + one.y + one.h - two.y + (one.words || two.words ? 12 : 24));
			}
			centres.push(at);
			for (const id of row) y.set(id, at);
			height = Math.max(height, at + Math.max(...row.map((id) => reach(id, 'down'))));
		});
	} else {
		const tall = (id: string) => ({ up: reach(id, 'up'), down: reach(id, 'down') });
		const near = (id: string) => wires.filter((wire) => wire.kind === 'flow' && (wire.from === id || wire.to === id)).map((wire) => (wire.from === id ? wire.to : wire.from));
		const need = (row: string[]) => row.slice(1).map((id, i) => tall(row[i]).down + tall(id).up + 20);
		// The same distance in every column, so that what belongs together stands level.
		const pitch = Math.max(0, ...grid.rows.flatMap(need));
		grid.rows.forEach((row) => row.forEach((id, i) => y.set(id, i * 110)));
		for (let pass = 0; pass < 14; pass++) {
			for (const row of pass % 2 ? [...grid.rows].reverse() : grid.rows) {
				const wishes = row.map((id) => {
					const others = near(id).filter((other) => rowOf.get(other) !== rowOf.get(id));
					return others.length ? mean(others.map((other) => y.get(other)!)) : y.get(id)! ;
				});
				const apart = need(row).map((least) => Math.max(least, Math.min(pitch, least * 1.5)));
				spread(wishes, apart, -1e6, 1e6).forEach((at, i) => y.set(row[i], at));
			}
		}
		const top = Math.min(...[...byId.keys()].map((id) => y.get(id)! - tall(id).up));
		for (const id of byId.keys()) y.set(id, y.get(id)! - top + 4);
		height = Math.max(...[...byId.keys()].map((id) => y.get(id)! + tall(id).down));
	}

	const placed = new Map<string, Placed>();
	for (const shape of shapes) {
		const { id } = shape;
		const [w, h] = halves.get(id)!;
		const turn = turns.get(id);
		placed.set(id, { id, x: x.get(id)!, y: y.get(id)!, w, h, ...(turn ? { turn } : {}), label: { ...labelRect(shape.form, x.get(id)!, y.get(id)!, w, h, labels.get(id)!, sides.get(id)!, width), side: sides.get(id)! } });
	}
	return { height, scale, direction: grid.direction, shapes: placed };
}

function labelSize(shape: Pick<Shape, 'name' | 'note' | 'quiet'>, most: number, sizeOf: SizeOf): { w: number; h: number } {
	const name = shape.name ? sizeOf(shape.name, shape.quiet ? 'note' : 'name', most) : { w: 0, h: 0 };
	if (!shape.note) return name;
	const note = sizeOf(shape.note, 'note', most);
	return { w: Math.max(name.w, note.w), h: name.h + (name.h && !shape.quiet ? BELOW_NAME : 0) + note.h };
}

/** From a sign to its words. */
const OFF = 5;

function labelRect(form: Form, x: number, y: number, w: number, h: number, size: { w: number; h: number }, side: LabelSide, width: number): Rect {
	if (side === 'inside') return { x: x - w, y: y - h, w: 2 * w, h: 2 * h };
	const left = side === 'right' ? x + w + 8 : side === 'left' ? x - w - 8 - size.w : clamp(x - size.w / 2, 1, Math.max(1, width - size.w - 1));
	// Beside a step they start as high as the step does; over a tip they need more air than over a round one.
	const beside = form === 'step' ? Math.min(-h * 0.8, -size.h / 2) : -size.h / 2;
	const top = side === 'below' ? y + h + OFF : side === 'above' ? y - h - (form === 'source' ? OFF + 4 : OFF) - size.h : y + beside;
	return { x: left, y: top, w: size.w, h: size.h };
}

// ---------------------------------------------------------------------------
// Lines
// ---------------------------------------------------------------------------

const STEP = 7;
/** Cells around the map, for lines that leave it a little. */
const RIM = 6;
const ROOM = 28;
/** Heights a dotted line tries out, and how many when there are lines everywhere. */
const MOST_LANES = 12;
const FEW_LANES = 4;
const CROWDED = 60;

/** How far from the middle the edge of a sign is, in this direction. */
function edge(form: Form, w: number, h: number, dx: number, dy: number, turn?: Turn): number {
	const long = Math.hypot(dx, dy) || 1;
	const ux = dx / long;
	const uy = dy / long;
	const points = corners(form, w, h, turn);
	if (!points) return (w * h) / Math.hypot(h * ux, w * uy);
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

/** Things go into a step through its flat side and come out at its tip. Every other sign takes them from anywhere. */
function port(one: Placed, other: Placed, out: boolean): Point | null {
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
const gapAt = (form: Form): number => (form === 'store' || form === 'goal' || form === 'round' ? 1.5 : form === 'box' ? 3 : 4.8);

const overlap = (a: Rect, b: Rect): number => Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)) * Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));

const side = (px: number, py: number, qx: number, qy: number, rx: number, ry: number) => Math.sign((qx - px) * (ry - py) - (qy - py) * (rx - px));

/** How often two chains of points cross. `box` is the room the second one takes. */
function crossing(a: readonly [number, number][], b: readonly [number, number][], box: Rect): number {
	let sum = 0;
	for (let i = 0; i + 1 < a.length; i++) {
		const ax = a[i][0];
		const ay = a[i][1];
		const bx = a[i + 1][0];
		const by = a[i + 1][1];
		if (Math.max(ax, bx) < box.x || Math.min(ax, bx) > box.x + box.w || Math.max(ay, by) < box.y || Math.min(ay, by) > box.y + box.h) continue;
		for (let k = 0; k + 1 < b.length; k++) {
			const cx = b[k][0];
			const cy = b[k][1];
			const dx = b[k + 1][0];
			const dy = b[k + 1][1];
			if (Math.max(ax, bx) < Math.min(cx, dx) || Math.max(cx, dx) < Math.min(ax, bx) || Math.max(ay, by) < Math.min(cy, dy) || Math.max(cy, dy) < Math.min(ay, by)) continue;
			if (side(ax, ay, bx, by, cx, cy) * side(ax, ay, bx, by, dx, dy) < 0 && side(cx, cy, dx, dy, ax, ay) * side(cx, cy, dx, dy, bx, by) < 0) sum++;
		}
	}
	return sum;
}

/** The room a chain of points takes. Never flat, so that it can overlap something. */
function boxOf(chain: readonly [number, number][]): Rect {
	const xs = chain.map(([x]) => x);
	const ys = chain.map(([, y]) => y);
	const x = Math.min(...xs) - 1;
	const y = Math.min(...ys) - 1;
	return { x, y, w: Math.max(...xs) - x + 1, h: Math.max(...ys) - y + 1 };
}

/** Even steps along a chain of points. */
function sample(chain: readonly [number, number][], step = STEP): { points: number[]; length: number } {
	const points: number[] = [];
	let length = 0;
	let carry = 0;
	for (let i = 0; i + 1 < chain.length; i++) {
		const [ax, ay] = chain[i];
		const [bx, by] = chain[i + 1];
		const long = Math.hypot(bx - ax, by - ay);
		for (let at = carry; at < long; at += step) points.push(ax + ((bx - ax) * at) / long, ay + ((by - ay) * at) / long);
		carry = long ? (carry <= long ? step - ((long - carry) % step || step) : carry - long) : carry;
		length += long;
	}
	points.push(...chain[chain.length - 1]);
	return { points, length };
}

const n1 = (n: number) => Math.round(n * 10) / 10;

/** The points of all lines by where they are, so that nobody has to go through every line to find its neighbours. */
class Trail {
	#across: number;
	#down: number;
	#cells: (number[] | null)[];
	constructor(width: number, height: number) {
		this.#across = Math.ceil(width / STEP) + 2 * RIM;
		this.#down = Math.ceil(height / STEP) + 2 * RIM;
		this.#cells = new Array(this.#across * this.#down).fill(null);
	}
	/** What lies outside goes with the outermost cells. */
	#key(cx: number, cy: number): number {
		return clamp(cx + RIM, 0, this.#across - 1) + clamp(cy + RIM, 0, this.#down - 1) * this.#across;
	}
	add(line: number, points: readonly number[]): void {
		for (let i = 0; i < points.length; i += 2) {
			const key = this.#key(Math.floor(points[i] / STEP), Math.floor(points[i + 1] / STEP));
			(this.#cells[key] ??= []).push(line, points[i], points[i + 1]);
		}
	}
	/** The lines that pass close by this point. */
	near(x: number, y: number): number[] | null {
		let found: number[] | null = null;
		const cx = Math.floor(x / STEP);
		const cy = Math.floor(y / STEP);
		for (let i = cx - 1; i <= cx + 1; i++) for (let k = cy - 1; k <= cy + 1; k++) {
			const cell = this.#cells[this.#key(i, k)];
			if (cell) for (let q = 0; q < cell.length; q += 3) if (Math.abs(cell[q + 1] - x) + Math.abs(cell[q + 2] - y) < STEP && !found?.includes(cell[q])) (found ??= []).push(cell[q]);
		}
		return found;
	}
	/** How many points of other lines are in here. */
	inside(x: number, y: number, w: number, h: number, but = -1): number {
		let sum = 0;
		for (let i = Math.floor(x / STEP); i <= Math.floor((x + w) / STEP); i++) for (let k = Math.floor(y / STEP); k <= Math.floor((y + h) / STEP); k++) {
			const cell = this.#cells[this.#key(i, k)];
			if (cell) for (let q = 0; q < cell.length; q += 3) if (cell[q] !== but && cell[q + 1] > x && cell[q + 1] < x + w && cell[q + 2] > y && cell[q + 2] < y + h) sum++;
		}
		return sum;
	}
}

type Chain = [number, number][];
interface Way {
	/** What it costs at least, before anybody has looked at what is in the way. */
	least: number;
	extra: number;
	/** Out of the sign, along a lane between two rows, and into the other one. */
	lane?: { shift: number; s: number; e: number; lane: number };
	/** Drawn only for a way that may still win. */
	draw(): { d: string; chain: Chain };
}
const PER_FLOW = 0.12;
const PER_DOTTED = 0.07;

function curve(a: Placed, fa: Form, b: Placed, fb: Form, bend: number, tip: number): Way | null {
	const pa = port(a, b, true);
	const pb = port(b, a, false);
	const from = pa ?? [a.x, a.y];
	const to = pb ?? [b.x, b.y];
	const dx = to[0] - from[0];
	const dy = to[1] - from[1];
	const far = Math.hypot(dx, dy) || 1;
	const off = clamp(bend * far, -150, 150);
	const cx = (from[0] + to[0]) / 2 + (-dy / far) * off;
	const cy = (from[1] + to[1]) / 2 + (dx / far) * off;
	const out = (pa ? 0 : edge(fa, a.w, a.h, cx - a.x, cy - a.y, a.turn)) + gapAt(fa);
	const into = (pb ? 0 : edge(fb, b.w, b.h, cx - b.x, cy - b.y, b.turn)) + gapAt(fb) + tip - INTO_TIP;
	const la = Math.hypot(cx - from[0], cy - from[1]) || 1;
	const lb = Math.hypot(cx - to[0], cy - to[1]) || 1;
	if (!bend && out + into > far - 2) return null;
	const ax = from[0] + ((cx - from[0]) / la) * out;
	const ay = from[1] + ((cy - from[1]) / la) * out;
	const bx = to[0] + ((cx - to[0]) / lb) * into;
	const by = to[1] + ((cy - to[1]) / lb) * into;
	const straight = Math.hypot(bx - ax, by - ay);
	if (!bend) return { extra: 0, least: straight * PER_DOTTED, draw: () => ({ d: `M${n1(ax)} ${n1(ay)}L${n1(bx)} ${n1(by)}`, chain: [[ax, ay], [bx, by]] }) };
	const extra = 26 + Math.abs(bend) * 26;
	return {
		extra,
		least: extra + straight * PER_DOTTED,
		draw() {
			const chain: Chain = [];
			for (let i = 0; i <= 16; i++) {
				const t = i / 16;
				chain.push([(1 - t) ** 2 * ax + 2 * (1 - t) * t * cx + t * t * bx, (1 - t) ** 2 * ay + 2 * (1 - t) * t * cy + t * t * by]);
			}
			return { d: `M${n1(ax)} ${n1(ay)}Q${n1(cx)} ${n1(cy)} ${n1(bx)} ${n1(by)}`, chain };
		}
	};
}

/** Straight pieces with square corners. */
function angled(raw: Chain, more = 0): Way {
	const chain = raw.filter(([x, y], i) => !i || Math.hypot(x - raw[i - 1][0], y - raw[i - 1][1]) > 0.5);
	const extra = 4 * (chain.length - 2) + more;
	let long = 0;
	for (let i = 1; i < chain.length; i++) long += Math.hypot(chain[i][0] - chain[i - 1][0], chain[i][1] - chain[i - 1][1]);
	return { extra, least: extra + long * PER_DOTTED, draw: () => ({ chain, d: chain.map(([x, y], i) => `${i ? 'L' : 'M'}${n1(x)} ${n1(y)}`).join('') }) };
}

function route(shapes: readonly Shape[], wires: readonly Wire[], placed: Places & { width: number }, sizeOf: SizeOf): Routed[] {
	const form = new Map(shapes.map((shape) => [shape.id, shape.form]));
	const all = [...placed.shapes.values()];
	const right = Math.max(...all.map((one) => Math.max(one.x + one.w, one.label.x + one.label.w))) + 14;
	const left = Math.min(...all.map((one) => Math.min(one.x - one.w, one.label.x)));
	const ys = [...new Set(all.map((one) => Math.round(one.y)))].sort((a, b) => a - b);
	const laneY = [...ys.slice(1).map((_, i) => laneBetween(all, ys[i], ys[i + 1])).flatMap((lane) => lane), placed.height + 8];
	const laneX = [Math.max(3, left - 14), Math.max(3, left - 5), Math.min(placed.width - 3, right - 6), ...gapsX(all)];
	const mostLanes = wires.length > CROWDED ? FEW_LANES : MOST_LANES;
	const done: Routed[] = [];
	const chains: { chain: Chain; box: Rect }[] = [];
	const trail = new Trail(placed.width, placed.height);

	// The shapes by where they and their names are, so that a point only asks the ones it may touch.
	const across = Math.ceil(placed.width / ROOM) + 1;
	const shapesAt: Placed[][] = [];
	for (const one of all) {
		const { label } = one;
		const last = Math.min(across - 1, Math.floor((Math.max(one.x + one.w, label.x + label.w) + 6) / ROOM));
		const bottom = Math.floor((Math.max(one.y + one.h, label.y + label.h) + 6) / ROOM);
		for (let cy = Math.max(0, Math.floor((Math.min(one.y - one.h, label.y) - 6) / ROOM)); cy <= bottom; cy++)
			for (let cx = Math.max(0, Math.floor((Math.min(one.x - one.w, label.x) - 6) / ROOM)); cx <= last; cx++) (shapesAt[cx + cy * across] ??= []).push(one);
	}

	/** What a way costs, or null as soon as it is dearer than the best one so far. */
	const price = (chain: Chain, extra: number, wire: Wire, most: number): { cost: number; points: number[]; length: number } | null => {
		const { points, length } = sample(chain);
		let cost = length * (wire.kind === 'flow' ? PER_FLOW : PER_DOTTED) + extra;
		const box = boxOf(chain);
		for (let i = 0; i < points.length; i += 2) {
			if (cost >= most) return null;
			const px = points[i];
			const py = points[i + 1];
			if (px < 1 || py < 0 || px > placed.width - 1) {
				cost += 60;
				continue;
			}
			for (const other of shapesAt[Math.floor(px / ROOM) + Math.floor(py / ROOM) * across] ?? []) {
				const mine = other.id === wire.from || other.id === wire.to;
				const w = other.w + (mine ? -4 : 5);
				const h = other.h + (mine ? -4 : 5);
				if (Math.abs(px - other.x) < w && Math.abs(py - other.y) < h && Math.hypot(px - other.x, py - other.y) < edge(form.get(other.id)!, w, h, px - other.x, py - other.y, other.turn)) cost += 40;
				const text = other.label;
				if (text.side !== 'inside' && px > text.x - 2 && px < text.x + text.w + 2 && py > text.y - 1 && py < text.y + text.h + 1) cost += wire.kind === 'flow' ? 3 : mine ? 5 : 9;
			}
		}
		for (const other of chains) {
			if (cost >= most) return null;
			if (overlap(box, other.box)) cost += crossing(chain, other.chain, other.box) * 22;
		}
		for (let i = 0; i < points.length; i += 4) for (const k of trail.near(points[i], points[i + 1]) ?? []) {
			// The dotted lines of one rule may share their way. A dotted arrow that ends on a full line would look like that line's own.
			if (wire.kind !== 'rule' || done[k].kind !== 'rule' || startOf.get(done[k].id) !== wire.from) cost += wire.kind !== 'flow' && done[k].kind === 'flow' && i > points.length - 14 ? 18 : 3;
		}
		return cost < most ? { cost, points, length } : null;
	};

	const startOf = new Map(wires.map((wire) => [wire.id, wire.from]));
	// What carries things goes first, short ways before long ones; the dotted ones find their way around.
	const far = (wire: Wire) => {
		const a = placed.shapes.get(wire.from)!;
		const b = placed.shapes.get(wire.to)!;
		const long = Math.hypot(a.x - b.x, a.y - b.y);
		// Of a rule's lines the longest shows the way, and the others branch off it.
		return wire.kind === 'flow' ? long : wire.kind === 'hint' ? 1e5 + long : 3e5 - long;
	};
	/** The lane a rule took to a row of signs, for its next line to the same row. */
	const taken = new Map<string, { shift: number; s: number; e: number; lane: number }>();
	for (const wire of [...wires].sort((a, b) => far(a) - far(b))) {
		const a = placed.shapes.get(wire.from)!;
		const b = placed.shapes.get(wire.to)!;
		const fa = form.get(wire.from)!;
		const fb = form.get(wire.to)!;
		const ways: (Way | null)[] = [];
		// A second line between the same two stands clear of the first. A rule goes straight only when that is level.
		const twin = wires.some((other) => other !== wire && ((other.from === wire.from && other.to === wire.to) || (other.from === wire.to && other.to === wire.from)));
		const level = Math.abs(a.x - b.x) < 8 || Math.abs(a.y - b.y) < 8;
		const bends = wire.kind === 'rule' ? (level ? [0] : []) : [0, 0.12, -0.12, 0.2, -0.2, 0.3, -0.3, 0.42, -0.42, 0.6, -0.6, 0.9, -0.9];
		for (const bend of bends) {
			const way = curve(a, fa, b, fb, bend, TIP[wire.kind]);
			if (way && wire.kind === 'hint') {
				way.extra += 10;
				way.least += 10;
			}
			ways.push(way);
		}
		const row = `${wire.from}\n${Math.round(b.y)}`;
		const shared = wire.kind === 'rule' ? taken.get(row) : undefined;
		if (wire.kind === 'rule' || (wire.kind === 'hint' && !twin)) {
			// Only the lanes nearby: in a map of thirty rows there are too many to try them all.
			const [upper, lower] = a.y < b.y ? [a.y, b.y] : [b.y, a.y];
			const off = (lane: number) => Math.max(0, upper - lane, lane - lower);
			const lanes = laneY.length <= mostLanes ? laneY : [...laneY].sort((p, q) => off(p) - off(q)).slice(0, mostLanes);
			const tipX = (side: number) => b.x + side * (b.w + 4.6 + TIP[wire.kind] - INTO_TIP);
			const tipY = (side: number) => b.y + side * (b.h + 4.6 + TIP[wire.kind] - INTO_TIP);
			// A box is wide enough to be left near its ends as well.
			for (const s of [-1, 1]) for (const shift of fa === 'box' ? [0, -0.46 * a.w, 0.46 * a.w] : [0]) {
				const ax = a.x + s * (a.w + 2);
				const ay = a.y + s * (a.h + 2);
				for (const e of [-1, 1]) {
					if (!shift) for (const lane of laneX)
						for (const aside of [0, 9, -9]) if ((lane - ax) * s >= 0 && (lane - tipX(e)) * e >= (aside ? 4 : 0)) ways.push(angled([[ax, a.y], [lane, a.y], [lane, b.y + aside], [tipX(e), b.y + aside]], aside ? 8 : 0));
					for (const lane of lanes)
						for (const aside of [0, 9, -9]) if ((lane - ay) * s >= 0 && (lane - tipY(e)) * e >= 4) {
							const same = shared && shared.shift === shift && shared.s === s && shared.e === e && shared.lane === lane;
							if (shared && !same) continue;
							ways.push({ ...angled([[a.x + shift, ay], [a.x + shift, lane], [b.x + aside, lane], [b.x + aside, tipY(e)]], shift ? 1 : 0), lane: { shift, s, e, lane } });
						}
					if (!shift && (b.x - ax) * s >= 0 && (a.y - tipY(e)) * e >= 0) ways.push(angled([[ax, a.y], [b.x, a.y], [b.x, tipY(e)]]));
					if ((b.y - ay) * s >= 0 && (a.x + shift - tipX(e)) * e >= 0) ways.push(angled([[a.x + shift, ay], [a.x + shift, b.y], [tipX(e), b.y]], shift ? 1 : 0));
					if (!shift) for (const lane of laneX)
						for (const low of lanes) if ((lane - ax) * s >= 0 && (low - tipY(e)) * e >= 4) ways.push(angled([[ax, a.y], [lane, a.y], [lane, low], [b.x + 9 * s, low], [b.x + 9 * s, tipY(e)]]));
				}
			}
		}
		let best: { d: string; chain: Chain; cost: number; points: number[]; length: number; lane?: Way['lane'] } | null = null;
		const branches = ways.filter((one) => one?.lane);
		// The most promising first: most of the others can't win after that and are never looked at.
		for (const way of (shared && branches.length ? branches : ways).filter((one) => one !== null).sort((p, q) => p.least - q.least)) {
			if (best && way.least >= best.cost) break;
			const { d, chain } = way.draw();
			const now = price(chain, way.extra, wire, best?.cost ?? Infinity);
			if (now) best = { d, chain, ...now, lane: way.lane };
		}
		if (!best) continue;
		if (best.lane && !shared) taken.set(row, best.lane);
		// The lane itself is there already.
		if (best.lane && shared) best.d = `M${best.chain.slice(-2).map(([x, y]) => `${n1(x)} ${n1(y)}`).join('L')}`;
		const { chain } = best;
		const [ex, ey] = chain[chain.length - 1];
		const [qx, qy] = chain[chain.length - 2];
		const angle = Math.atan2(ey - qy, ex - qx);
		done.push({ id: wire.id, kind: wire.kind, d: best.d, points: best.points, length: best.length, tip: { x: ex + Math.cos(angle) * (TIP[wire.kind] - INTO_TIP), y: ey + Math.sin(angle) * (TIP[wire.kind] - INTO_TIP), angle } });
		trail.add(chains.length, best.points);
		chains.push({ chain, box: boxOf(chain) });
	}

	const tips = done.map(({ tip }): Rect => ({ x: tip.x - 5 - 5 * Math.cos(tip.angle), y: tip.y - 5 - 5 * Math.sin(tip.angle), w: 10, h: 10 }));
	settleLabels(shapes, placed, trail, tips, sizeOf);
	const texts: (Rect & { of?: string })[] = all.filter((one) => one.label.side !== 'inside').map((one) => ({ ...one.label, of: one.id }));
	const byId = new Map(wires.map((wire) => [wire.id, wire]));
	const spots = wires.length > CROWDED ? [0.5, 0.4, 0.6, 0.3, 0.7, 0.2, 0.8] : [0.5, 0.45, 0.55, 0.4, 0.6, 0.35, 0.65, 0.3, 0.7, 0.25, 0.75, 0.2, 0.8, 0.15, 0.85];
	// Long words first, they have the fewest places to go.
	for (const [k, line] of [...done.entries()].sort(([, a], [, b]) => (byId.get(b.id)!.label?.length ?? 0) - (byId.get(a.id)!.label?.length ?? 0))) {
		const { label: words, kind, from, to } = byId.get(line.id)!;
		if (!words) continue;
		// Words close to a name read as if they were about that part.
		const airTo = ({ of }: { of?: string }) => (kind === 'hint' ? 8 : of === from || of === to ? 1 : 6);
		let best: { rect: Routed['label'] & object; cost: number } | null = null;
		for (const most of [130, 84, 62]) {
			const size = sizeOf(words, 'wire', most);
			for (const t of spots) {
				const i = Math.min(line.points.length - 4, Math.max(0, Math.round((t * line.points.length) / 2) * 2));
				const [px, py, qx, qy] = line.points.slice(i, i + 4);
				const long = Math.hypot(qx - px, qy - py) || 1;
				const nx = -(qy - py) / long;
				const ny = (qx - px) / long;
				for (const s of [1, -1, 0, 1.5, -1.5, 2.4, -2.4]) {
					const away = s * (Math.abs(nx) * (size.w / 2 + 8) + Math.abs(ny) * (size.h / 2 + 4));
					const standing = s !== 0 && Math.abs(nx) > 0.7;
					const rect = { x: px + nx * away - size.w / 2, y: py + ny * away - size.h / 2, w: size.w, h: size.h, align: !standing ? ('center' as const) : nx * s > 0 ? ('start' as const) : ('end' as const) };
					// Beside a line that runs up or down, narrow words stay closer to it.
					let cost = Math.abs(t - 0.5) * 16 + (s === 0 || Math.abs(s) > 2 ? 14 : Math.abs(s) > 1 ? 9 : 0) + (most === 130 ? (standing ? 6 : 0) : most === 84 ? (standing ? 0 : 5) : standing ? 3 : 12);
					if (rect.x < 0 || rect.x + rect.w > placed.width || rect.y < 0) cost += 400;
					for (const other of all) cost += overlap(rect, { x: other.x - other.w - 2, y: other.y - other.h - 2, w: 2 * other.w + 4, h: 2 * other.h + 4 }) * (form.get(other.id) === 'diamond' ? 0.5 : 1);
					for (const text of texts) cost += overlap(rect, { x: text.x - 3, y: text.y - airTo(text), w: text.w + 6, h: text.h + 2 * airTo(text) }) * 1.2;
					for (const tip of tips) cost += overlap(rect, tip) * 0.6;
					if (best && cost >= best.cost) continue;
					cost += trail.inside(rect.x - 1, rect.y, rect.w + 2, rect.h, k) * 9;
					if (best && cost >= best.cost) continue;
					// Close to another line it reads as that line's words.
					cost += trail.inside(rect.x - 9, rect.y - 7, rect.w + 18, rect.h + 14, k) * 4;
					if (best && cost >= best.cost) continue;
					// Further from its own line than from another one.
					const gap = Math.abs(s) > 1 ? Math.abs(away) / 3 + 6 : 6;
					if (s && trail.inside(rect.x - gap, rect.y - gap, rect.w + 2 * gap, rect.h + 2 * gap, k)) cost += 20;
					if (!best || cost < best.cost) best = { rect, cost };
				}
			}
		}
		line.label = best!.rect;
		texts.push(best!.rect);
	}
	return wires.map((wire) => done.find((line) => line.id === wire.id)).filter((line): line is Routed => !!line);
}

/** Once the lines are there, a name beside a shape may be better off on the other side. */
function settleLabels(shapes: readonly Shape[], placed: Places & { width: number }, trail: Trail, tips: readonly Rect[], sizeOf: SizeOf): void {
	const all = [...placed.shapes.values()];
	const byId = new Map(shapes.map((shape) => [shape.id, shape]));
	const { width } = placed;
	for (const one of all) {
		if (one.label.side === 'inside') continue;
		const now = one.label.side;
		const others = placed.direction === 'down' ? (['right', 'left', 'below', 'above'] as const) : (['below', 'above', 'right', 'left'] as const);
		const options = [now, ...others.filter((side) => side !== now)];
		let best: { rect: Rect; side: LabelSide; cost: number } | null = null;
		// Broken into more lines it may stand clear of what it would lie on.
		const slim = labelSize(byId.get(one.id)!, 62, sizeOf);
		for (const size of slim.w < one.label.w - 8 ? [one.label, slim] : [one.label]) for (const side of options) {
			for (const lift of side === 'right' || side === 'left' ? [0, -0.24, 0.24, -0.38, 0.38] : [0]) {
				const rect = labelRect(byId.get(one.id)!.form, one.x, one.y, one.w, one.h, size, side, width);
				rect.y += lift * (size.h + one.h);
				let cost = (side === now ? 0 : 14) + (size === slim ? 12 : 0);
				if (lift) cost += 4;
				if (rect.x < 0 || rect.x + rect.w > width || rect.y < 0) cost += 900;
				for (const other of all) {
					if (other === one) continue;
					cost += overlap(rect, { x: other.x - other.w - 2, y: other.y - other.h - 2, w: 2 * other.w + 4, h: 2 * other.h + 4 });
					if (other.label.side !== 'inside') cost += overlap(rect, other.label) * 1.5;
				}
				cost += trail.inside(rect.x - 2, rect.y - 1, rect.w + 4, rect.h + 2) * 8;
				for (const tip of tips) cost += overlap(rect, tip) * 0.6;
				if (!best || cost < best.cost) best = { rect, side, cost };
			}
		}
		one.label = { ...best!.rect, side: best!.side };
	}
}

/** Free heights between two rows. */
function laneBetween(all: readonly Placed[], above: number, below: number): number[] {
	const bottom = Math.max(...all.filter((one) => Math.round(one.y) === above).map((one) => Math.max(one.y + one.h, one.label.side === 'below' ? one.label.y + one.label.h : 0)));
	const top = Math.min(...all.filter((one) => Math.round(one.y) === below).map((one) => Math.min(one.y - one.h, one.label.side === 'above' ? one.label.y : Infinity)));
	return top - bottom > 12 ? [bottom + (top - bottom) * 0.5, bottom + (top - bottom) * 0.3] : [(bottom + top) / 2];
}

/** Free ways from top to bottom between the shapes. */
function gapsX(all: readonly Placed[]): number[] {
	const spans = all.map((one) => [one.x - one.w - 6, one.x + one.w + 6]).sort((a, b) => a[0] - b[0]);
	const gaps: number[] = [];
	let end = -Infinity;
	for (const [from, to] of spans) {
		if (from > end && end > -Infinity) gaps.push((from + end) / 2);
		end = Math.max(end, to);
	}
	return gaps.slice(0, 6);
}

/** Cuts off empty edges and makes room for whatever ended up above or below. */
function trim(layout: Layout): Layout {
	let top = Infinity;
	let bottom = 0;
	const see = (rect: Rect) => {
		top = Math.min(top, rect.y);
		bottom = Math.max(bottom, rect.y + rect.h);
	};
	for (const one of layout.shapes.values()) {
		see({ x: 0, w: 0, y: one.y - one.h - 2, h: 2 * one.h + 4 });
		if (one.label.side !== 'inside') see(one.label);
	}
	for (const wire of layout.wires) {
		for (let i = 1; i < wire.points.length; i += 2) see({ x: 0, w: 0, y: wire.points[i] - 1, h: 2 });
		if (wire.label) see(wire.label);
	}
	const by = 3 - top;
	if (Math.abs(by) > 0.5) {
		for (const one of layout.shapes.values()) {
			one.y += by;
			one.label.y += by;
		}
		for (const wire of layout.wires) {
			wire.points = wire.points.map((n, i) => (i % 2 ? n + by : n));
			wire.tip.y += by;
			if (wire.label) wire.label.y += by;
			wire.d = wire.d.replace(/(-?[\d.]+) (-?[\d.]+)/g, (_, x: string, y: string) => `${x} ${n1(Number(y) + by)}`);
		}
	}
	return { ...layout, height: bottom + by + 3 };
}
