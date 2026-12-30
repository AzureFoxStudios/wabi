import { beforeEach, describe, expect, test } from 'bun:test';
import { get } from 'svelte/store';
import { renderElements } from './boardRenderer';
import { boardStore } from './boardStore';
import { getSelectionBBox, getSelectionHandles, hitTestElement } from './coords';
import type { BoardElement, Point, StrokeElement } from './elementTypes';
import { goAlong, handwriting, NOTE, type Device, type Sample } from './handwriting.fixture';
import { matchSymbol } from './mathRecognition';
import { FEATURE_DIM, MATH_TEMPLATES } from './mathTemplates';
import { placeLine, smoothStrokePoints, storedLine, strokeWidthAt } from './penLine';
import { getToolHandler, type ToolPointerEvent } from './tools';

// A line is stored with few points and short numbers, and nobody may see a difference: not on screen, not where it is
// touched, not in what the formula reader makes of it.

globalThis.requestAnimationFrame ??= ((run: () => void) => { run(); return 0; }) as unknown as typeof requestAnimationFrame;
globalThis.cancelAnimationFrame ??= () => {};

type Any = any;
const strokes = () => get(boardStore).elements as StrokeElement[];
const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;
const at = ({ x, y, pressure = 1 }: Point): ToolPointerEvent => {
	const { viewport } = get(boardStore);
	return { boardX: x, boardY: y, screenX: (x - viewport.x) * viewport.zoom, screenY: (y - viewport.y) * viewport.zoom, pressure, shiftKey: false, ctrlKey: false, altKey: false, button: 0 };
};
/** With the tool, from the first place to the last. */
function use(tool: 'pen' | 'select', places: Point[]) {
	const hand = getToolHandler(tool).onPointerDown(at(places[0]))!;
	for (const place of places.slice(1)) hand.onPointerMove(at(place));
	const before = hand.getPreview();
	hand.onPointerUp(at(places.at(-1)!));
	return before as StrokeElement;
}
/** Pressed on the line itself: around one that is selected already, a handle of its frame may be nearer. */
function drag(from: Point, to: Point) {
	boardStore.clearSelection();
	use('select', [from, to]);
}
/** What the pen stores for these lines, and what it stored before: every point, six between two of them, with all digits. */
function write(lines: Sample[][], zoom = 1) {
	boardStore.setViewport({ x: 0, y: 0, zoom });
	for (const line of lines) use('pen', line);
	const stored = strokes();
	return stored.map((now, index): [StrokeElement, StrokeElement] => {
		const raw = lines[index].slice(0, 1);
		for (const next of lines[index]) if (Math.hypot(next.x - raw.at(-1)!.x, next.y - raw.at(-1)!.y) >= 1.5 / Math.max(1, zoom)) raw.push(next);
		return [now, { ...now, points: smoothStrokePoints(raw), strokeWidth: get(boardStore).style.strokeWidth }];
	});
}

type Spot = { x: number; y: number; r: number };
/** Where the renderer puts the middle of a stroke and how wide it makes it there, at about every half pixel. */
function onScreen(stroke: StrokeElement): Spot[] {
	const spots: Spot[] = [];
	let path: number[][] = [], shapes: number[][][] = [];
	const go = (from: Spot, to: Spot) => {
		const steps = Math.max(1, Math.ceil(Math.hypot(to.x - from.x, to.y - from.y) * 2));
		for (let step = spots.length ? 1 : 0; step <= steps; step++) spots.push({ x: from.x + (to.x - from.x) * step / steps, y: from.y + (to.y - from.y) * step / steps, r: from.r + (to.r - from.r) * step / steps });
	};
	const ctx: Any = {
		save() {}, restore() {}, scale() {}, translate() {}, setLineDash() {}, closePath() {}, getTransform: () => ({ a: 1, b: 0 }),
		beginPath() { shapes = []; },
		moveTo(...to: number[]) { shapes.push(path = [to]); },
		lineTo: (...to: number[]) => path.push(to),
		quadraticCurveTo: (...to: number[]) => path.push(to),
		arc(x: number, y: number, r: number) { if (stroke.points.length === 1) spots.push({ x, y, r }); },
		fill() {
			const middle = ([ax, ay]: number[], [bx, by]: number[]) => ({ x: (ax + bx) / 2, y: (ay + by) / 2, r: Math.hypot(ax - bx, ay - by) / 2 });
			for (const shape of shapes) for (let i = 0; i < shape.length / 2 - 1; i++) go(middle(shape[i], shape.at(-1 - i)!), middle(shape[i + 1], shape.at(-2 - i)!));
		},
		stroke() {
			const r = ctx.lineWidth / 2;
			let [x, y] = path[0];
			for (const [a, b, c, d] of path.slice(1)) {
				const from = { x, y, r }, steps = c === undefined ? 1 : Math.ceil(Math.min(12, Math.hypot(c - x, d - y) * 2 + 1));
				for (let step = 1; step <= steps; step++) {
					const t = step / steps, to = c === undefined ? { x: a, y: b, r }
						: { x: (1 - t) ** 2 * from.x + 2 * t * (1 - t) * a + t * t * c, y: (1 - t) ** 2 * from.y + 2 * t * (1 - t) * b + t * t * d, r };
					go({ x, y, r }, to);
					({ x, y } = to);
				}
			}
		}
	};
	renderElements(ctx, [stroke], { x: 0, y: 0, zoom: 1 });
	return spots;
}
/** In pixels at this zoom: the largest distance between the two on screen, and the largest difference in width. */
function apart(one: StrokeElement, other: StrokeElement, zoom = 1): { away: number; wider: number } {
	const [a, b] = [one, other].map((stroke) => onScreen({ ...stroke, strokeWidth: stroke.strokeWidth * zoom, points: stroke.points.map((point) => ({ ...point, x: point.x * zoom, y: point.y * zoom })) }));
	let away = 0, wider = 0;
	for (const [from, to] of [[a, b], [b, a]]) for (const spot of from) {
		const there = to.slice(0, Math.max(1, to.length - 1)).map((start, i) => {
			const end = to[i + 1] ?? start, [dx, dy] = [end.x - start.x, end.y - start.y];
			const t = dx || dy ? Math.max(0, Math.min(1, ((spot.x - start.x) * dx + (spot.y - start.y) * dy) / (dx * dx + dy * dy))) : 0;
			return { distance: Math.hypot(spot.x - start.x - t * dx, spot.y - start.y - t * dy), wider: Math.abs(spot.r - start.r - t * (end.r - start.r)) * 2 };
		});
		const near = Math.min(...there.map(({ distance }) => distance));
		away = Math.max(away, near);
		// Where a line crosses itself another part of it is as near.
		wider = Math.max(wider, Math.min(...there.filter(({ distance }) => distance < near + 0.4).map((one) => one.wider)));
	}
	return { away, wider };
}
const worst = (pairs: [StrokeElement, StrokeElement][], zoom = 1) => pairs.map(([now, before]) => apart(now, before, zoom))
	.reduce((most, one) => ({ away: Math.max(most.away, one.away), wider: Math.max(most.wider, one.wider) }));
/** One large letter, so that the handles around it do not cover its line. */
const letter = (device: Device) => handwriting('g', device, { size: 120 });
const places = (stroke: StrokeElement) => stroke.points.map(({ x, y }) => [x, y]);

beforeEach(() => {
	boardStore.setBoardId('pen');
	boardStore.forget('pen');
});

describe('what a line takes', () => {
	for (const [device, times] of [['mouse', 8], ['finger', 10], ['pen', 5]] as [Device, number][]) {
		test(`half a page written with a ${device} takes a small part of the room, and looks the same`, () => {
			const pairs = write(handwriting(NOTE, device));
			expect(pairs.length).toBeGreaterThan(200);
			const now = bytes(pairs.map(([one]) => one)), before = bytes(pairs.map(([, one]) => one));
			expect(before / now).toBeGreaterThan(times);
			const { away, wider } = worst(pairs);
			expect(away).toBeLessThan(0.36);
			expect(wider).toBeLessThan(0.36);
		});
	}

	test('drawn enlarged it is stored as much finer', () => {
		const small = handwriting(NOTE.slice(0, 60), 'pen').map((line) => line.map(({ x, y, pressure }) => ({ x: x / 8, y: y / 8, pressure })));
		const { away, wider } = worst(write(small, 8), 8);
		expect(away).toBeLessThan(0.36);
		// Half the width may be as far off as the course of the line.
		expect(wider).toBeLessThan(0.5);
	});

	test('a line that is as wide everywhere says so once', () => {
		const [[mouse], [finger], [pen]] = (['mouse', 'finger', 'pen'] as const).map((device) => {
			boardStore.forget('pen');
			return write([goAlong([[10, 10], [60, 30], [90, 80]], device)])[0];
		});
		boardStore.setStyle({ strokeWidth: 4 });
		expect(mouse.points.some((point) => 'pressure' in point)).toBe(false);
		expect(finger.points.some((point) => 'pressure' in point)).toBe(false);
		expect([mouse.strokeWidth, finger.strokeWidth, pen.strokeWidth]).toEqual([4, 2.8, 4]);
		expect(pen.points.every(({ pressure }) => pressure! > 0 && pressure! <= 1)).toBe(true);
	});

	test('a straight line needs two points, a corner stays a corner and a dot a dot', () => {
		const way = (...ends: [number, number][]): Sample[] => ends.slice(1).flatMap(([x, y], i) => Array.from({ length: 30 }, (_, n) => ({ x: ends[i][0] + (x - ends[i][0]) * n / 29, y: ends[i][1] + (y - ends[i][1]) * n / 29, pressure: 1 })));
		const pairs = write([way([0, 0], [100, 50]), way([0, 0], [60, 80], [120, 0]), way([0, 0], [80, 0], [0, 4]), [{ x: 7, y: 7, pressure: 1 }]]);
		expect(places(pairs[0][0])).toEqual([[0, 0], [100, 50]]);
		expect(worst(pairs).away).toBeLessThan(0.36);
		expect(places(pairs[3][0])).toEqual([[7, 7]]);
	});

	test('what is seen while drawing is what is stored', () => {
		for (const device of ['mouse', 'finger', 'pen'] as const) {
			boardStore.forget('pen');
			const seen = use('pen', handwriting('g', device)[0]);
			expect(apart(seen, strokes()[0]).away).toBeLessThan(0.36);
			expect(seen.points.some((point) => 'pressure' in point)).toBe(strokes()[0].points.some((point) => 'pressure' in point));
			expect(seen.strokeWidth).toBe(strokes()[0].strokeWidth);
		}
	});

	test('a soft edge stays as soft, and a thin line as thin in the middle', () => {
		const line = Array.from({ length: 60 }, (_, i) => ({ x: i * 5, y: 20, pressure: 0.2 + 0.65 * (1 - Math.abs(i / 29.5 - 1)) }));
		boardStore.setStyle({ strokeWidth: 1 });
		expect(apart(use('pen', line), strokes()[0]).wider).toBeLessThan(0.15);
		try {
			for (const device of ['mouse', 'finger'] as const) {
				boardStore.forget('pen');
				boardStore.setStyle({ strokeWidth: 40, hardness: 0 });
				const [[now, old]] = write(letter(device)), seen = use('pen', letter(device)[0]);
				expect([now.strokeWidth, seen.strokeWidth]).toEqual([40, 40]);
				expect(apart(now, seen).away).toBeLessThan(0.36);
				// The same for one of an older app, on the first move and on the next.
				boardStore.forget('pen');
				boardStore.addElement(old);
				let from = old.points[9], points = 0;
				for (const more of [10, 7]) {
					drag(from, { x: from.x + more, y: from.y });
					from = { x: from.x + more, y: from.y };
					expect(strokes()[0].strokeWidth).toBe(40);
					points ||= strokes()[0].points.length;
					expect(strokes()[0].points.length).toBe(points);
				}
				// One from a finger keeps its pressure and most of its points: it is wide, and an older app would show gaps where it bends.
				if (device === 'mouse') expect(points).toBeLessThan(old.points.length / 3);
				expect(bytes(strokes()[0])).toBeLessThan(bytes(old) / 1.5);
			}
		} finally {
			boardStore.setStyle({ strokeWidth: 4, hardness: 1 });
		}
	});

	test('nor does a line jump that was drawn fast, or with a pen that is pressed almost the same everywhere', () => {
		const way = (step: number, pressure: (along: number) => number, ...ends: [number, number][]): Sample[] => ends.slice(1).flatMap(([x, y], i) => {
			const [a, b] = ends[i], steps = Math.ceil(Math.hypot(x - a, y - b) / step);
			return Array.from({ length: steps }, (_, n) => ({ x: a + (x - a) * (n + 1) / steps, y: b + (y - b) * (n + 1) / steps, pressure: pressure(i + (n + 1) / steps) }));
		});
		const lines: [string, number, Sample[]][] = [
			['a bump that is not worth a point', 1, way(6, (along) => 0.5 + 0.1 * Math.max(0, 1 - Math.abs(along - 0.5) * 8), [0, 0], [300, 0], [592, 67])],
			['the same, enlarged', 4, way(2, (along) => 0.5 + 0.03 * Math.max(0, 1 - Math.abs(along - 0.5) * 8), [0, 0], [75, 0], [148, 17])],
			['a fast zigzag', 1, way(60, () => 1, [0, 0], [120, 60], [0, 120], [120, 180], [0, 240])],
			['the same with a finger', 1, way(60, () => 0.5, [0, 0], [120, 60], [0, 120], [120, 180], [0, 240])],
			['slow corners', 1, way(3, () => 0.5, [0, 0], [100, 0], [100, 100], [20, 90], [150, 95])]
		];
		for (const [name, zoom, line] of lines) {
			boardStore.forget('pen');
			boardStore.setViewport({ x: 0, y: 0, zoom });
			const seen = use('pen', line), { away, wider } = apart(seen, strokes()[0], zoom);
			expect([name, away < 0.36, wider < 0.5]).toEqual([name, true, true]);
		}
	});
});

describe('what is drawn', () => {
	/** The calls that put ink on the board for these strokes. */
	const ink = (...strokes: StrokeElement[]) => {
		const calls: string[] = [], turns: number[] = [];
		let shape: number[][] = [];
		const ctx: Any = new Proxy({}, {
			get: (_, name: string) => name === 'fill' || name === 'stroke' ? () => calls.push(name)
				: name === 'moveTo' ? (...to: number[]) => { shape = [to]; }
				: name === 'lineTo' ? (...to: number[]) => shape.push(to)
				: name === 'closePath' ? () => {
					for (let i = 0; i < shape.length / 2 - 1; i++) {
						const piece = [shape[i], shape[i + 1], shape.at(-2 - i)!, shape.at(-1 - i)!];
						turns.push(piece.reduce((sum, [x, y], n) => sum + x * piece[(n + 1) % 4][1] - piece[(n + 1) % 4][0] * y, 0));
					}
				}
				: () => {},
			set: () => true
		});
		renderElements(ctx, strokes, { x: 0, y: 0, zoom: 1 });
		return { calls, turns };
	};

	test('a stroke is one shape: no stripes, and see-through ink is as light everywhere', () => {
		const [[pen, oldPen]] = write(letter('pen'));
		expect(ink(pen).calls).toEqual(['fill']);
		expect(ink(oldPen).calls).toEqual(['fill']);
		// A piece that turns the other way cuts a hole where it lies on another one.
		boardStore.forget('pen');
		for (const pair of [[pen, oldPen], ...write(handwriting('dog', 'pen', { size: 6 }))]) expect(ink(...pair).turns.every((turn) => turn > 0)).toBe(true);
		boardStore.forget('pen');
		const [[mouse, oldMouse]] = write(letter('mouse'));
		expect(ink(mouse).calls).toEqual(['stroke']);
		expect(ink(oldMouse).calls).toEqual(['fill']);
	});

	test('an older app draws a pen line in straight pieces, and no gap between them can be seen', () => {
		for (const [now, before] of write(handwriting(NOTE, 'pen'))) {
			const gaps = ({ points, strokeWidth }: StrokeElement) => points.slice(1, -1).map((point, i) => {
				const [a, b] = [points[i], points[i + 2]].map((one) => Math.atan2(one.y - point.y, one.x - point.x));
				return Math.abs(Math.cos((a - b) / 2)) * 2 * strokeWidthAt(point.pressure, strokeWidth) / 2;
			});
			expect(Math.max(0, ...gaps(now))).toBeLessThan(Math.max(0.4, ...gaps(before)) + 0.05);
		}
	});
});

describe('a stored line', () => {
	const short = (el: BoardElement) => !/\d\.\d{4}/.test(JSON.stringify({ ...el, rotation: 0 }));

	test('keeps its points and its short numbers, however often it is moved', () => {
		const [[line]] = write(letter('pen'));
		boardStore.select([line.id]);
		let [x, y] = [line.points[4].x, line.points[4].y];
		for (let turn = 0; turn < 40; turn++) {
			const to = { x: x + (turn % 2 ? -7.313 : 7.419), y: y + (turn % 3 ? 3.777 : -7.271) };
			use('select', [{ x, y }, { x: x + 1, y }, to]);
			({ x, y } = strokes()[0].points[4]);
		}
		const now = strokes()[0], by = { x: now.points[0].x - line.points[0].x, y: now.points[0].y - line.points[0].y };
		expect(now.points.length).toBe(line.points.length);
		for (const [index, point] of now.points.entries()) {
			expect(point.x - line.points[index].x).toBeCloseTo(by.x, 6);
			expect(point.y - line.points[index].y).toBeCloseTo(by.y, 6);
		}
		expect(short(now)).toBe(true);
	});

	test('is not thinned again after an older app moved or sized it', () => {
		for (const device of ['mouse', 'finger', 'pen'] as const) {
			boardStore.forget('pen');
			const [[line]] = write(handwriting('g', device));
			const large = line.points.map((point) => ({ ...point, x: point.x * 5.0371 + 0.123456, y: point.y * 5.0371 }));
			boardStore.updateElement(line.id, { points: large });
			drag(large[2], { x: large[2].x + 10, y: large[2].y });
			const now = strokes()[0].points;
			expect(now.length).toBe(large.length);
			for (const [index, point] of now.entries()) expect(Math.hypot(point.x - 10 - large[index].x, point.y - large[index].y)).toBeLessThan(0.002);
		}
	});

	test('of an older app looks the same after it was moved, also with few points far apart', () => {
		const around = Array.from({ length: 24 }, (_, i) => ({ x: 200 + 30 * Math.cos(i / 2), y: 200 + 30 * Math.sin(i / 2) + i * 4, pressure: 0.5 }));
		const zigzag = Array.from({ length: 9 }, (_, i) => ({ x: 100 + i % 2 * 50.4, y: 100 + i * 20.7, pressure: 1 }));
		for (const points of [around, zigzag]) {
			boardStore.forget('pen');
			const [[made]] = write(letter('mouse')), old = { ...made, points, strokeWidth: 4 };
			boardStore.forget('pen');
			boardStore.addElement(old);
			drag(points[4], { x: points[4].x + 10, y: points[4].y + 5 });
			const now = strokes()[0], { away, wider } = apart({ ...now, points: now.points.map((point) => ({ ...point, x: point.x - 10, y: point.y - 5 })) }, old);
			expect([away < 0.2, wider < 0.02]).toEqual([true, true]);
		}
	});

	test('without a width keeps its course too', () => {
		const [[, old]] = write(letter('finger'));
		for (const strokeWidth of [0, undefined as never]) {
			const moved = placeLine({ points: old.points, strokeWidth })(({ x, y }) => ({ x, y }));
			expect(moved.points!.length).toBeGreaterThan(8);
			expect(moved.strokeWidth).toBeGreaterThan(0);
		}
	});

	test('straight up or straight across can be sized', () => {
		for (const [from, to, by] of [[{ x: 100.02, y: 50 }, { x: 99.98, y: 150 }, { x: 1, y: 30 }], [{ x: 50, y: 100 }, { x: 150, y: 100 }, { x: 30, y: 1 }]]) {
			boardStore.forget('pen');
			const [[line]] = write([goAlong([[from.x, from.y], [to.x, to.y]], 'mouse')]);
			expect(Math.min(line.width, line.height)).toBe(0);
			boardStore.select([line.id]);
			const end = { x: line.x + line.width, y: line.y + line.height };
			use('select', [end, { x: end.x + by.x, y: end.y + by.y }]);
			const now = strokes()[0];
			expect([now.x, now.y, now.width, now.height, ...places(now).flat()].every(Number.isFinite)).toBe(true);
			expect(Math.max(now.width, now.height)).toBeGreaterThan(115);
			expect(Math.min(now.width, now.height)).toBe(0);
		}
	});

	test('comes back to where it was when it is dragged there', () => {
		const [[line]] = write(letter('mouse'));
		const start = line.points[3];
		boardStore.select([line.id]);
		use('select', [start, { x: start.x + 30, y: start.y }, start]);
		expect(strokes()[0].points).toEqual(line.points);
	});

	test('has short numbers after it was sized, turned and copied', () => {
		const [[line]] = write(letter('mouse'));
		boardStore.select([line.id]);
		const right = line.x + line.width, low = line.y + line.height;
		use('select', [{ x: right, y: low }, { x: right + 11.37, y: low + 9.13 }]);
		expect(strokes()[0].points.length).toBe(line.points.length);
		expect(strokes()[0].points).not.toEqual(line.points);
		expect(short(strokes()[0])).toBe(true);
		const sized = strokes()[0].points;
		const turn = getSelectionHandles(getSelectionBBox(strokes())!, get(boardStore).viewport, 12).find(({ position }) => position === 'rotate')!;
		use('select', [turn, { x: turn.x + 40, y: turn.y + 5 }]);
		expect(strokes()[0].points).not.toEqual(sized);
		expect(short(strokes()[0])).toBe(true);
		boardStore.duplicateElements([line.id]);
		expect(strokes().map(short)).toEqual([true, true]);
	});

	test('of an older app becomes small when somebody moves it, and stepping back brings the old one', () => {
		const [[, old]] = write(letter('finger'));
		boardStore.forget('pen');
		boardStore.addElement(old);
		boardStore.select([old.id]);
		const from = old.points[9];
		use('select', [from, { x: from.x + 10, y: from.y + 5 }]);
		const now = strokes()[0];
		expect(bytes(now)).toBeLessThan(bytes(old) / 8);
		const back = { ...now, points: now.points.map((point) => ({ ...point, x: point.x - 10, y: point.y - 5 })) };
		expect(apart(back, old).away).toBeLessThan(0.2);
		expect(apart(back, old).wider).toBeLessThan(0.02);
		boardStore.undo();
		expect(strokes()[0].points).toEqual(old.points);
	});

	test('is found where it is drawn', () => {
		for (const [now, before] of write(handwriting('dog', 'mouse'))) for (const { x, y } of before.points) expect(hitTestElement(now, x, y, 0.5)).toBe(true);
	});

	test('is read as the same sign of a formula', () => {
		for (const { symbolId, strokes: shapes } of MATH_TEMPLATES) {
			const drawn = shapes.map((shape) => Array.from({ length: (FEATURE_DIM - 1) / 2 }, (_, i) => ({ x: 200 + shape[i * 2] * 60, y: 200 + shape[i * 2 + 1] * 60, pressure: 1 })));
			const before = matchSymbol(drawn.map((points) => ({ points: smoothStrokePoints(points) }))), now = matchSymbol(drawn.map((points) => storedLine(smoothStrokePoints(points), 4)));
			// A nought and an O are drawn the same, so either may come first.
			const same = before.filter(({ distance }) => distance - before[0].distance < 0.05).map((one) => one.symbolId);
			expect({ symbolId, same, read: same.includes(now[0].symbolId) }).toEqual({ symbolId, same, read: true });
			expect(Math.abs(now[0].confidence - before[0].confidence)).toBeLessThan(0.02);
		}
	});
});
