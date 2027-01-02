import { describe, expect, test } from 'bun:test';
import { FLOW_EXAMPLES } from './examples';
import { layOut, type Layout, type Rect, type Shape, type SizeOf, type Wire } from './layout';
import en from '../i18n/locales/en.json';
import { drawingOf } from './look';
import { readyToRun } from './engine';
import { TIP } from './signs';
import { readFlowText } from './text';
import { noteOf, wireWords } from './words';

/** About as wide as the real letters, broken into lines where the words end. */
const sizeOf: SizeOf = (text, style, most) => {
	const letter = style === 'name' ? 6.9 : 6.2;
	let lines = 0;
	let widest = 0;
	for (const row of text.split('\n')) {
		let line = 0;
		lines++;
		for (const word of row.split(' ')) {
			const w = word.length * letter;
			if (line && line + letter + w > most) {
				lines++;
				line = 0;
			}
			line += (line ? letter : 0) + w;
			widest = Math.max(widest, line);
		}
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

test('words on a line are nearer to that line than to any other', () => {
	const flow = (en as { flow: Record<string, string> }).flow;
	const say = (key: string, { values = {} }: { values?: Record<string, string | number> } = {}) => flow[key.slice(5)].replace(/\{(\w+)\}/g, (_, name) => String(values[name]));
	const voice = { say, locale: 'en' };
	const wrong: string[] = [];
	for (const { key, text } of FLOW_EXAMPLES) for (const width of [328, 394, 515, 611, 760]) {
		const { doc } = readFlowText(text);
		const net = readyToRun(doc);
		const { shapes, wires } = drawingOf(doc, { note: (part) => noteOf(doc, part, {}, voice), wire: (i) => wireWords(doc, doc.links[i], {}, voice) });
		const map = layOut(shapes, wires, width, sizeOf);
		for (const wire of map.wires) {
			const { label } = wire;
			if (!label) continue;
			const far = (points: number[]) => {
				let least = Infinity;
				for (let i = 0; i < points.length; i += 2) least = Math.min(least, Math.hypot(Math.max(label.x - points[i], 0, points[i] - label.x - label.w), Math.max(label.y - points[i + 1], 0, points[i + 1] - label.y - label.h)));
				return least;
			};
			const own = far(wire.points);
			for (const other of map.wires) if (other !== wire && far(other.points) < own - 1) wrong.push(`${key} at ${width}: "${wires.find((one) => one.id === wire.id)!.label}" of ${wire.id} (${own.toFixed(0)}) stands at ${other.id.replace('\n', '')} (${far(other.points).toFixed(0)})`);
		}
	}
	console.log(wrong.join('\n'));
	// Where two lines leave the same small shape side by side there is not always a better place.
	expect(wrong.length).toBeLessThanOrEqual(3);
});

test('between two signs that stand close the way stays straight and gets a smaller tip', () => {
	const map = layOut([{ id: 'a', form: 'store', name: 'A' }, { id: 'b', form: 'step', name: 'B' }] as Shape[], [{ id: 'w', kind: 'flow', from: 'a', to: 'b' }] as Wire[], 300, sizeOf);
	const small = FLOW_EXAMPLES.flatMap(({ text }) => [300, 316, 328, 360].flatMap((width) => draw(text, width).wires)).filter((wire) => wire.tip.size < TIP[wire.kind]);
	expect(map.wires[0].tip.size).toBe(TIP.flow);
	expect(small.length).toBeGreaterThan(0);
	for (const { points, length, tip } of small) {
		expect(tip.size).toBeGreaterThanOrEqual(4);
		expect(Math.hypot(points.at(-2)! - points[0], points.at(-1)! - points[1])).toBeCloseTo(length, 0);
	}
});

test('the most a map may hold is laid out before anybody notices', () => {
	const many = (n: number, line: (i: number) => string) => Array.from({ length: n }, (_, i) => line(i)).join('\n');
	const texts = {
		'dotted all over': many(160, (i) => `P${i % 60} ..> P${(i * 7 + 3) % 60}: word ${i}`),
		'full all over': many(160, (i) => `P${i % 60} -> P${(i * 7 + 3) % 60}: word ${i}`),
		'one long row': many(59, (i) => `P${i} -> P${i + 1}`) + '\n' + many(100, (i) => `P${i % 60} ..> P${(i * 13 + 5) % 60}: w`),
		rules: many(5, (i) => `rule R${i}: when P1 over ${i}, stop ${Array.from({ length: 28 }, (_, k) => `P${k}`).join(', ')}`) + '\nP1 -> P2'
	};
	for (const [what, text] of Object.entries(texts)) for (const width of [300, 700]) {
		// What it worked, not how long it waited for a busy machine.
		const from = process.cpuUsage().user;
		draw(text, width);
		const took = (process.cpuUsage().user - from) / 1000;
		console.log(`${what} at ${width}: ${Math.round(took)} ms`);
		expect({ what, width, slow: took > 1500 }).toEqual({ what, width, slow: false });
	}
});
