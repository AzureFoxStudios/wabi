import { describe, expect, test } from 'bun:test';
import { FLOW_EXAMPLES } from './examples';
import { layOut, type Layout, type Rect, type SizeOf } from './layout';
import { drawingOf } from './look';
import { readFlowText } from './text';

/** About as wide as the real letters, broken into lines where the words end. */
const sizeOf: SizeOf = (text, style, most) => {
	const letter = style === 'name' ? 6.9 : 6.2;
	let line = 0;
	let lines = 1;
	let widest = 0;
	for (const word of text.split(' ')) {
		const w = word.length * letter;
		if (line && line + letter + w > most) {
			lines++;
			line = 0;
		}
		line += (line ? letter : 0) + w;
		widest = Math.max(widest, line);
	}
	return { w: Math.ceil(widest), h: lines * 16 };
};
const draw = (text: string, width: number): Layout => {
	const { shapes, wires } = drawingOf(readFlowText(text).doc, { note: () => 'one every minute', wire: (i) => (i % 2 ? '' : '20 coins') });
	return layOut(shapes, wires, width, sizeOf);
};
const over = (a: Rect, b: Rect): number => Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)) * Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));

describe('every width', () => {
	for (const { key, text } of FLOW_EXAMPLES) {
		test(key, () => {
			for (let width = 200; width <= 1100; width += 60) {
				const map = draw(text, width);
				const shapes = [...map.shapes.values()];
				for (const [i, one] of shapes.entries()) {
					const where = `${key} at ${width}: ${one.id}`;
					expect(`${where} ${one.x - one.w >= -0.5 && one.x + one.w <= width + 0.5}`).toBe(`${where} true`);
					expect(one.y - one.h).toBeGreaterThanOrEqual(-0.5);
					expect(one.y + one.h).toBeLessThanOrEqual(map.height + 0.5);
					for (const other of shapes.slice(i + 1)) {
						const box = (shape: typeof one): Rect => ({ x: shape.x - shape.w, y: shape.y - shape.h, w: shape.w * 2, h: shape.h * 2 });
						expect(`${where} on ${other.id}: ${over(box(one), box(other)) > 1}`).toBe(`${where} on ${other.id}: false`);
					}
				}
				for (const wire of map.wires) {
					expect(wire.length).toBeGreaterThan(0);
					expect(wire.points.every(Number.isFinite)).toBe(true);
					for (let i = 0; i < wire.points.length; i += 2) expect(wire.points[i] >= -2 && wire.points[i] <= width + 2).toBe(true);
				}
			}
		});
	}
});

test('names stand clear of each other on a phone and on a page', () => {
	for (const { key, text } of FLOW_EXAMPLES) for (const width of [328, 568, 720]) {
		const labels = [...draw(text, width).shapes.values()].filter((shape) => shape.label.w && shape.label.side !== 'inside');
		let bad = 0;
		labels.forEach((a, i) => labels.slice(i + 1).forEach((b) => (bad += over(a.label, b.label) > 12 ? 1 : 0)));
		expect(`${key} ${width}: ${bad}`).toBe(`${key} ${width}: 0`);
	}
});

test('odd maps: alone, in a circle, to itself, very many', () => {
	for (const text of ['Barrel: store', 'A -> B -> C -> A', 'A -> A -> B', 'A -> B\nC -> D\nE: store', Array.from({ length: 60 }, (_, i) => `P${i} -> P${(i * 7 + 3) % 60}`).join('\n'), Array.from({ length: 30 }, (_, i) => `Hub -> Spoke ${i}`).join('\n')]) {
		for (const width of [200, 600]) {
			const start = performance.now();
			const map = draw(text, width);
			expect(performance.now() - start).toBeLessThan(400);
			expect(map.height).toBeGreaterThan(0);
			expect(map.height).toBeLessThan(20_000);
			for (const shape of map.shapes.values()) expect(Number.isFinite(shape.x) && Number.isFinite(shape.y)).toBe(true);
		}
	}
	expect(layOut([], [], 300, sizeOf).height).toBe(0);
});
