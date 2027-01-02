import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { renderLayersWithBlend } from './boardRenderer';

// Each layer is drawn on a canvas of its own: as large as it is shown, and only about as much of it as is on screen.

type Any = any;
const page = globalThis as Any, before = page.document;
let canvases: Any[], name = 0, layer: Any;

/** A canvas that remembers how it was drawn. `runs`: the scale of each time it was drawn anew. */
function canvas() {
	const one: Any = { width: 0, height: 0, runs: [], shown: [], blurs: [], shapes: 0, texts: 0 };
	let scale = 1;
	const calls: Any = {
		clearRect: () => { scale = 1; one.runs.push(0); one.shapes = one.texts = 0; },
		scale: (by: number) => { scale *= by; one.runs[one.runs.length - 1] = scale; },
		getTransform: () => ({ a: scale, b: 0 }),
		strokeRect: () => { one.shapes += 1; },
		stroke: () => { one.shapes += 1; },
		fillText: () => { one.texts += 1; },
		measureText: (text: string) => ({ width: text.length * 10 }),
		drawImage: (_: Any, ...where: number[]) => one.shown.push(where)
	};
	const context = new Proxy({}, {
		get: (_, call) => calls[call] ?? (() => {}),
		set: (_, field, value) => { if (field === 'shadowBlur' && value) one.blurs.push(value); return true; }
	});
	return Object.assign(one, { getContext: () => context });
}
const drawing = (more: Any) => ({ id: `thing-${more.x}`, y: 0, width: 100, height: 100, zIndex: 1, opacity: 1, strokeColor: '#111111', strokeWidth: 2, fillColor: 'transparent', layerId: layer.id, updatedAt: 1, type: 'rect', ...more });

function screen(elements: Any[], dpr = 1) {
	const main = canvas();
	main.runs.push(1);
	return {
		main,
		look: (x: number, y: number, zoom = 1, moving = false) => {
			main.shown.length = 0;
			return renderLayersWithBlend(main.getContext(), elements, { x, y, zoom }, [layer], 800, 600, dpr, undefined, moving);
		}
	};
}

beforeEach(() => {
	canvases = [];
	layer = { id: `sharp-${name++}`, order: 0, createdAt: 0, name: '', visible: true, opacity: 1 };
	page.document = { createElement: () => { const one = canvas(); canvases.push(one); return one; } };
});
afterEach(() => { page.document = before; });

describe('a layer on screen', () => {
	test('is drawn as large as it is shown', () => {
		const { look } = screen([drawing({ x: 0 })], 1.5);
		for (const zoom of [1, 4, 0.25]) expect(look(0, 0, zoom)).toBe(true);
		expect(canvases).toHaveLength(1);
		expect(canvases[0].runs).toEqual([1.5, 6, 0.375]);
	});

	test('takes no more room than the screen and a bit, however far apart things are, and leaves out what is far off', () => {
		const { look, main } = screen([drawing({ x: 0 }), drawing({ x: 60000, y: 40000 }), drawing({ x: -50000 })]);
		look(0, 0);
		expect(canvases[0].width * canvases[0].height).toBeLessThanOrEqual(1200 * 900);
		expect(canvases[0].shapes).toBeLessThanOrEqual(2);
		look(20000, 20000);
		look(59900, 39900);
		expect(canvases[0].width * canvases[0].height).toBeLessThanOrEqual(1200 * 900);
		expect(main.shown).toHaveLength(1);
	});

	test('has a long text also where its box has been made small', () => {
		const text = { type: 'text', text: 'A long line that somebody wrote. '.repeat(5), fontSize: 20, height: 24 };
		for (const textAlign of ['left', 'right']) {
			layer = { ...layer, id: `sharp-${name++}` };
			const { look } = screen([drawing({ x: 1000, ...text, textAlign }), drawing({ x: 9000 }), drawing({ x: -9000 })]);
			look(textAlign === 'left' ? 1700 : -200, 0);
			expect(canvases.at(-1).texts).toBe(1);
		}
	});

	test('is not drawn anew for a small step aside, but for a large one', () => {
		const { look, main } = screen([drawing({ x: 0 }), drawing({ x: 5000 })]);
		look(1000, 0);
		look(1100, 0.4);
		look(900, 0);
		expect(canvases[0].runs).toHaveLength(1);
		// Whole pixels, without a size: nothing is blurred.
		expect(main.shown).toEqual([[-100, expect.any(Number)]]);
		look(1300, 0);
		expect(canvases[0].runs).toHaveLength(2);
	});

	test('is stretched while the zoom changes, as long as it reaches, and says so', () => {
		const { look, main } = screen([drawing({ x: 0 }), drawing({ x: 5000 })]);
		look(1000, 0);
		expect(look(1100, 50, 2, true)).toBe(false);
		expect(canvases[0].runs).toEqual([1]);
		expect(main.shown[0]).toHaveLength(4);
		// It holds a quarter more on each side. Further out some would be missing.
		expect(look(0, 0, 0.3, true)).toBe(true);
		expect(look(1100, 50, 2)).toBe(true);
		expect(canvases[0].runs).toEqual([1, 0.3, 2]);
	});

	test('has edges as soft as the zoom makes them', () => {
		const { look } = screen([drawing({ x: 0, type: 'stroke', strokeWidth: 10, hardness: 0.5, points: [{ x: 0, y: 0 }, { x: 50, y: 50 }] })]);
		look(0, 0);
		look(0, 0, 3);
		expect(canvases[0].blurs).toEqual([10, 30]);
	});
});
