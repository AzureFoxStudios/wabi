import { beforeEach, describe, expect, test } from 'bun:test';
import { get } from 'svelte/store';
import { copiedElsewhere, copyByButton, forBoard, pasteByButton, putInClipboard, takeFromClipboard } from './boardClipboard';
import { clearAuthSession } from '$lib/authSession';
import { boxesOnBoard, nextZoom, someInView, viewOfAll, zoomedTo } from './boardFit';
import { mayErase } from './boardElements';
import { boardStore, setPatchListener } from './boardStore';
import { boardToScreen, frameOf, getElementBBox, getSelectionHandles, handleCursor, hitTestElement, hitTestHandle, pickElement, type HandlePosition } from './coords';
import type { BoardElement } from './elementTypes';
import { readElement } from './fromOutside';
import { alignSelection, getToolHandler, nudgeSelection, type ToolPointerEvent } from './tools';

// What the hand does to things on a board: turn, size, push, copy, and find them again.

globalThis.requestAnimationFrame ??= ((run: () => void) => { run(); return 0; }) as unknown as typeof requestAnimationFrame;
globalThis.cancelAnimationFrame ??= () => {};

type Any = any;
const QUARTER = Math.PI / 2;
const thing = (id: string, more: Any = {}): Any => ({
	id, type: 'rect', x: 0, y: 0, width: 100, height: 40, rotation: 0, zIndex: 1, layerId: get(boardStore).activeLayerId, opacity: 1,
	strokeColor: '#111111', strokeWidth: 2, fillColor: 'transparent', createdBy: '', updatedAt: 1, locked: false, ...more
});
const put = (...all: Any[]) => { for (const one of all) boardStore.addElement(one); boardStore.select(all.map(({ id }) => id)); };
const now = (id: string): Any => get(boardStore).elements.find((one) => one.id === id);
const round = (value: Any): Any => JSON.parse(JSON.stringify(value, (_, one) => typeof one === 'number' ? Math.round(one * 100) / 100 + 0 : one));
const box = (id: string) => round(getElementBBox(now(id)));
const at = (x: number, y: number, shiftKey = false): ToolPointerEvent => {
	const { viewport } = get(boardStore), on = boardToScreen(x, y, viewport);
	return { boardX: x, boardY: y, screenX: on.x, screenY: on.y, pressure: 1, shiftKey, ctrlKey: false, altKey: false, button: 0 };
};
const handle = (position: HandlePosition) => {
	const { elements, selection, viewport } = get(boardStore), { x, y } = getSelectionHandles(frameOf(elements.filter(({ id }) => selection.has(id)))!, viewport).find((one) => one.position === position)!;
	return { x: x / viewport.zoom + viewport.x, y: y / viewport.zoom + viewport.y };
};
/** Pulls this handle so far, in board units. */
function pull(position: HandlePosition, dx: number, dy: number, shift = false) {
	const from = handle(position), hand = getToolHandler('select').onPointerDown(at(from.x, from.y))!;
	hand.onPointerMove(at(from.x + dx, from.y + dy, shift));
	hand.onPointerUp(at(from.x + dx, from.y + dy, shift));
}
/** Turns what is selected by this much, around where its middle is on the board. */
function turn(by: number, shift = false) {
	const { elements, selection } = get(boardStore), frame = frameOf(elements.filter(({ id }) => selection.has(id)))!;
	const from = handle('rotate'), mx = frame.x + frame.width / 2, my = frame.y + frame.height / 2, long = Math.hypot(from.x - mx, from.y - my), start = Math.atan2(from.y - my, from.x - mx);
	const hand = getToolHandler('select').onPointerDown(at(from.x, from.y))!, to = at(mx + long * Math.cos(start + by), my + long * Math.sin(start + by), shift);
	hand.onPointerMove(to);
	hand.onPointerUp(to);
}
const undo = () => boardStore.undo();

beforeEach(() => {
	boardStore.setBoardId('hand');
	boardStore.forget('hand');
	boardStore.setViewport({ x: -300, y: 170, zoom: 0.8 });
});

describe('turning', () => {
	test('turns a box around its middle, wherever the board was moved to, and one step brings it back', () => {
		for (const type of ['rect', 'ellipse', 'text', 'image', 'code', 'math']) {
			put(thing(type, { type, text: 'a', code: 'a', latex: 'a', fontSize: 16, src: '/a' }));
			turn(QUARTER);
			expect(round(now(type).angle)).toBe(1.57);
			expect(box(type)).toEqual({ x: 30, y: -30, width: 40, height: 100 });
			undo();
			expect([now(type).angle, box(type)]).toEqual([undefined, { x: 0, y: 0, width: 100, height: 40 }]);
			undo();
		}
	});

	test('turns a line by its ends and a stroke by its points', () => {
		put(thing('line', { type: 'line' }), thing('stroke', { type: 'stroke', points: [{ x: 0, y: 0 }, { x: 100, y: 40 }] }));
		turn(QUARTER);
		expect(round([now('line').x, now('line').y, now('line').width, now('line').height])).toEqual([70, -30, -40, 100]);
		expect(round(now('stroke').points)).toEqual([{ x: 70, y: -30 }, { x: 30, y: 70 }]);
		expect(box('line')).toEqual(box('stroke'));
		expect([now('line').angle, now('stroke').angle]).toEqual([undefined, undefined]);
	});

	test('takes several around their common middle', () => {
		put(thing('a'), thing('b', { x: 300 }));
		turn(QUARTER);
		expect([box('a'), box('b')]).toEqual([{ x: 180, y: -180, width: 40, height: 100 }, { x: 180, y: 120, width: 40, height: 100 }]);
	});

	test('goes in steps of 15 degrees with Shift, and comes back to upright', () => {
		put(thing('a', { angle: 0.4 }));
		turn(0.2, true);
		expect(round(now('a').angle)).toBe(0.52);
		turn(-0.5, true);
		expect(round(now('a').angle)).toBe(0);
	});

	test('leaves things upright that an older app counted as turned', () => {
		put(thing('a', { rotation: 1 }));
		expect(box('a')).toEqual({ x: 0, y: 0, width: 100, height: 40 });
	});

	test('is found where it is drawn, and its handles are at its corners', () => {
		put(thing('a', { angle: QUARTER, width: 200, height: 80 }));
		const hit = (x: number, y: number) => hitTestElement(now('a'), x, y, 1);
		expect([hit(100, 130), hit(100, -50), hit(50, 40), hit(150, 40)]).toEqual([true, true, false, false]);
		expect(round(handle('nw'))).toEqual({ x: 140, y: -60 });
		expect([handleCursor('n'), handleCursor('n', QUARTER), handleCursor('se', -QUARTER)]).toEqual(['ns-resize', 'ew-resize', 'nesw-resize']);
	});
});

describe('sizing', () => {
	test('leaves the other side where it is', () => {
		for (const [position, dx, dy, still] of [['e', 50, 0, 'w'], ['w', -50, 0, 'e'], ['n', 0, -30, 's'], ['s', 0, 30, 'n'], ['nw', -50, -20, 'se'], ['sw', -50, 20, 'ne'], ['ne', 50, -20, 'sw'], ['se', 50, 20, 'nw']] as const) for (const angle of [0, 0.7, 2.5]) {
			boardStore.forget('hand');
			boardStore.setViewport({ x: 7, y: -9, zoom: 2 });
			put(thing('a', { angle }));
			const before = round(handle(still)), cos = Math.cos(angle), sin = Math.sin(angle);
			pull(position, dx * cos - dy * sin, dx * sin + dy * cos);
			expect(round(handle(still))).toEqual(before);
			expect(round([now('a').width, now('a').height])).toEqual([100 + Math.abs(dx), 40 + Math.abs(dy)]);
		}
	});

	test('makes letters larger with their box, never wider', () => {
		put(thing('a', { type: 'text', text: 'a', fontSize: 20 }));
		pull('se', 100, 40);
		expect(round([now('a').fontSize, now('a').width, now('a').height])).toEqual([40, 200, 80]);
		pull('e', -100, 0);
		expect(round([now('a').fontSize, now('a').width, now('a').height])).toEqual([20, 100, 40]);
	});

	test('sizes a group with something turned in it evenly', () => {
		put(thing('a', { angle: 0.5 }), thing('b', { x: 300 }));
		const { width } = frameOf(get(boardStore).elements)!;
		pull('e', width, 0);
		expect(round([now('a').width, now('a').height, now('a').angle, now('b').width, now('b').height])).toEqual([200, 80, 0.5, 200, 80]);
	});

	test('keeps a flat line a line, also when it goes up', () => {
		put(thing('flat', { type: 'line', height: 0 }), thing('up', { type: 'arrow', y: 200, height: -100 }));
		boardStore.select(['flat']);
		pull('se', 50, 0);
		expect(round([now('flat').width, now('flat').height])).toEqual([150, 0]);
		boardStore.select(['up']);
		expect(box('up')).toEqual({ x: 0, y: 100, width: 100, height: 100 });
		pull('n', 0, -50);
		expect(round([now('up').y, now('up').height])).toEqual([200, -150]);
	});

	test('leaves room to take hold of something small', () => {
		put(thing('dot', { x: 100, y: 200, width: 6, height: 6 }));
		const hand = getToolHandler('select').onPointerDown(at(103, 203))!;
		hand.onPointerMove(at(153, 203));
		hand.onPointerUp(at(153, 203));
		expect(round([now('dot').x, now('dot').width])).toEqual([150, 6]);
	});
});

describe('pushing', () => {
	test('a click with an unsteady hand moves nothing', () => {
		put(thing('a'));
		boardStore.setViewport({ x: 0, y: 0, zoom: 1 });
		const hand = getToolHandler('select').onPointerDown(at(50, 20))!;
		hand.onPointerMove(at(51, 20));
		hand.onPointerUp(at(51, 20));
		expect(now('a').x).toBe(0);
	});

	test('what is stopped in the middle does not move a moment later', () => {
		put(thing('a'));
		const later: Array<() => void> = [], before = [globalThis.requestAnimationFrame, globalThis.cancelAnimationFrame];
		globalThis.requestAnimationFrame = (run: Any) => later.push(run);
		globalThis.cancelAnimationFrame = (nth: number) => { later[nth - 1] = () => {}; };
		try {
			const hand = getToolHandler('select').onPointerDown(at(50, 1))!;
			hand.onPointerMove(at(70, 1));
			hand.stop!();
			for (const run of later) run();
			expect([later.length, now('a').x]).toEqual([1, 0]);
		} finally {
			[globalThis.requestAnimationFrame, globalThis.cancelAnimationFrame] = before as Any;
		}
	});

	test('Shift takes one more and one less', () => {
		put(thing('a'), thing('b', { x: 300 }));
		boardStore.select(['a']);
		const press = (x: number) => { getToolHandler('select').onPointerDown(at(x, 20, true)); return [...get(boardStore).selection]; };
		expect([press(350), press(50)]).toEqual([['a', 'b'], ['b']]);
	});

	test('steps with an arrow key are one step to take back while the key is held', () => {
		put(thing('a'), thing('s', { type: 'stroke', points: [{ x: 0, y: 0 }, { x: 5, y: 5 }] }));
		expect([nudgeSelection(1, 0, false), nudgeSelection(1, 0, true), nudgeSelection(0, 10, false)]).toEqual([true, true, true]);
		expect([now('a').x, now('a').y, now('s').points[1]]).toEqual([2, 10, { x: 7, y: 15 }]);
		undo();
		expect([now('a').x, now('a').y]).toEqual([2, 0]);
		undo();
		expect([now('a').x, now('s').points[1]]).toEqual([0, { x: 5, y: 5 }]);
		boardStore.clearSelection();
		expect(nudgeSelection(1, 0, false)).toBe(false);
	});

	test('what is on a hidden layer stays where it is', () => {
		boardStore.addLayer({ id: 'away', name: 'away' });
		put(thing('a', { layerId: 'away' }));
		boardStore.updateLayer('away', { visible: false });
		boardStore.select(['a']);
		expect([nudgeSelection(1, 0, false), now('a').x]).toEqual([false, 0]);
	});

	test('letters stay large enough to be found', () => {
		put(thing('a', { type: 'text', text: 'a', fontSize: 16, width: 400, height: 20 }));
		pull('e', -395, 0);
		expect([now('a').fontSize, now('a').height]).toEqual([4, 5]);
	});

	test('a finger catches a handle from further away, and still takes hold of a small thing', () => {
		const vp = { x: 0, y: 0, zoom: 1 }, large = getSelectionHandles({ x: 0, y: 0, width: 200, height: 200 }, vp), small = getSelectionHandles({ x: 0, y: 0, width: 10, height: 10 }, vp);
		expect([hitTestHandle(large, 218, 200, 44)?.position, hitTestHandle(large, 218, 200, 22), hitTestHandle(small, 5, 5, 44)]).toEqual(['se', null, null]);
	});

	test('things line up by what one sees of them', () => {
		put(thing('a', { angle: QUARTER }), thing('s', { type: 'stroke', x: 200, points: [{ x: 200, y: 0 }, { x: 260, y: 5 }] }), thing('l', { type: 'line', x: 500, width: -80 }));
		alignSelection('x', 'min');
		expect([box('a').x, box('s').x, box('l').x]).toEqual([30, 30, 30]);
		undo();
		expect([box('s').x, box('l').x]).toEqual([200, 420]);
	});

	test('what lies on a higher layer is what one takes hold of', () => {
		const low = get(boardStore).activeLayerId;
		put(thing('low', { zIndex: 9 }));
		boardStore.addLayer({ id: 'high', name: 'high' });
		put(thing('high', { layerId: 'high' }));
		const { elements, layers } = get(boardStore);
		expect([low !== 'high', pickElement(elements, 50, 20, 1, layers)?.id]).toEqual([true, 'high']);
	});
});

describe('for the others', () => {
	test('a turn that is taken back is told as one', () => {
		const told: Any[] = [];
		setPatchListener((type, payload) => { if (type === 'update') told.push(JSON.parse(JSON.stringify(payload))); });
		try {
			put(thing('a'), thing('b', { x: 300 }));
			turn(QUARTER);
			told.length = 0;
			undo();
			expect(told.map(({ id, changes }) => [id, changes.angle, 'x' in changes, 'y' in changes])).toEqual([['a', 0, true, true], ['b', 0, true, true]]);
		} finally { setPatchListener(null); }
	});

	test('a turn goes back as a whole, also when somebody else changed the font meanwhile', () => {
		put(thing('a', { type: 'text', text: 'a', fontSize: 16, fontFamily: 'serif' }), thing('b', { x: 300 }));
		turn(QUARTER);
		boardStore.updateElementsSilent([{ id: 'a', partial: { fontFamily: 'monospace' } as Any }]);
		undo();
		expect([now('a').x, now('a').y, now('a').angle ?? 0, now('a').fontFamily]).toEqual([0, 0, 0, 'monospace']);
	});
});

describe('copying', () => {
	const clipboard = () => { const held = new Map<string, string>(); return { setData: (kind: string, value: string) => held.set(kind, value), getData: (kind: string) => held.get(kind) ?? '' } as unknown as DataTransfer; };

	test('goes over the clipboard to another board, all of it as one step', () => {
		put(thing('words', { type: 'text', text: 'Hello', fontSize: 16, angle: 0.3, zIndex: 5 }), thing('under', { zIndex: 2, x: 10 }), thing('line', { type: 'stroke', points: [{ x: 0, y: 0 }, { x: 10, y: 10 }] }));
		const held = clipboard();
		expect(putInClipboard(held, 'hand', get(boardStore))).toEqual(['line', 'under', 'words']);
		expect(held.getData('text/plain')).toBe('Hello');
		boardStore.setBoardId('other');
		boardStore.forget('other');
		const { elements } = takeFromClipboard(held)!;
		boardStore.pasteElements(elements, 1000, 0);
		const made = get(boardStore).elements as Any[];
		expect(made.map(({ type, x, angle }) => [type, x, angle])).toEqual([['stroke', 1000, undefined], ['rect', 1010, undefined], ['text', 1000, 0.3]]);
		expect(made[0].points).toEqual([{ x: 1000, y: 0 }, { x: 1010, y: 10 }]);
		expect(made.map(({ zIndex }) => zIndex)).toEqual([1, 2, 3]);
		expect([made.every(({ layerId }) => layerId === get(boardStore).activeLayerId), get(boardStore).selection.size]).toEqual([true, 3]);
		undo();
		expect(get(boardStore).elements).toEqual([]);
	});

	test('leaves the clipboard alone when nothing is selected', () => {
		const held = clipboard();
		held.setData('text/plain', 'mine');
		expect([putInClipboard(held, 'hand', get(boardStore)), held.getData('text/plain'), takeFromClipboard(held)]).toEqual([[], 'mine', null]);
	});

	test('a picture gets a file of its own on every other board, also on one of another server with the same name', async () => {
		const held = clipboard();
		put(thing('words', { type: 'text', text: 'Hello', fontSize: 16, fontId: 'font' }));
		putInClipboard(held, 'hand', get(boardStore));
		const carried = takeFromClipboard(held)!, font = async (one: typeof carried, to: string) => ((await forBoard(one, to)).elements[0] as Any).fontId;
		expect(held.getData('application/x-wabi-board')).not.toContain('http');
		expect([await font(carried, 'hand'), await font(carried, 'other'), await font({ ...carried, board: carried.board + 1 }, 'hand')]).toEqual(['font', undefined, undefined]);
	});

	test('with the buttons: what was copied here, unless something newer is in the clipboard', async () => {
		const before = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
		const item = (kind: string, value: string) => ({ types: [kind], getType: async () => new Blob([value], { type: kind }) });
		let inside: Any[] = [], asked = 0, may = true, written: string[] = [];
		const system = { read: async () => { asked++; if (!may) throw new Error('no'); return inside; }, writeText: async (words: string) => { written.push(words); } };
		const use = (clipboard: Any) => Object.defineProperty(globalThis, 'navigator', { value: { clipboard }, configurable: true });
		const found = async () => { const got = await pasteByButton(); return got && typeof got === 'object' && 'elements' in got ? got.elements.map((el: Any) => el.id) : got; };
		try {
			use(system);
			put(thing('words', { type: 'text', text: 'Hello\nyou', fontSize: 16 }));
			expect(copyByButton('hand', get(boardStore))).toEqual(['words']);
			expect([await found(), asked, written]).toEqual([['words'], 0, ['Hello\nyou']]);
			// Somebody was elsewhere: only then is the clipboard looked into.
			copiedElsewhere();
			inside = [item('text/plain', 'Hello\r\nyou')];
			expect([await found(), asked]).toEqual([['words'], 1]);
			inside = [item('text/plain', 'from a letter')];
			expect(await found()).toBe('from a letter');
			inside = [item('image/png', 'dots')];
			expect([(await found() as Any).name, (await found() as Any).type]).toEqual(['picture.png', 'image/png']);
			may = false;
			expect(await found()).toEqual(['words']);
			// A plain http address has no clipboard for buttons.
			use(undefined);
			expect(await found()).toEqual(['words']);
			boardStore.clearSelection();
			expect([copyByButton('hand', get(boardStore)), await found()]).toEqual([[], ['words']]);
			// Whoever signs in next gets nothing of it.
			clearAuthSession();
			expect(await found()).toBe(null);
		} finally {
			if (before) Object.defineProperty(globalThis, 'navigator', before); else delete (globalThis as Any).navigator;
		}
	});

	test('cut out is only what no lock holds', () => {
		put(thing('free'), thing('own lock', { locked: true }));
		for (const lock of ['locked', 'lockPosition', 'lockPixels']) { boardStore.addLayer({ id: lock, name: lock, [lock]: true }); boardStore.addElement(thing(lock)); }
		const { elements, layers } = get(boardStore), on = elements.map((el) => ['locked', 'lockPosition', 'lockPixels'].includes(el.id) ? { ...el, layerId: el.id } : el) as BoardElement[];
		expect(mayErase({ elements: on, layers }, [...on.map(({ id }) => id), 'nothing'])).toEqual(['free']);
	});

	test('takes nothing that no board can hold', () => {
		for (const bad of [null, 5, {}, { ...thing('a'), type: 'script' }, { ...thing('a'), type: 'constructor' }, { ...thing('a'), x: 'here' }, { ...thing('a'), x: 1e300 }, { ...thing('a'), type: 'stroke', points: [{ x: 1 }] }, { ...thing('a'), type: 'image' }, { ...thing('a'), type: 'flow-node', role: 'boss', label: '' }]) expect(readElement(bad)).toBe(null);
		expect(readElement({ ...thing('a'), angle: NaN, onclick: 'x', locked: true, opacity: '1' })).toMatchObject({ id: 'a', type: 'rect', locked: false, opacity: 1 });
		expect(Object.keys(readElement({ ...thing('a'), angle: NaN, onclick: 'x' })!)).not.toContain('onclick');
	});
});

describe('finding everything again', () => {
	const room = { x: 200, y: 0, width: 800, height: 600 };
	const boxes = () => boxesOnBoard(get(boardStore).elements, get(boardStore).layers, () => null);

	test('shows all of it in the free part of the screen, and nothing larger than it is', () => {
		put(thing('a', { x: -5000, y: 3000 }), thing('b', { x: 4000, y: -2000 }));
		expect(someInView(boxes(), { x: 0, y: 0, zoom: 1 }, 1000, 600)).toBe(false);
		const view = viewOfAll(boxes(), room);
		for (const { x, y, width, height } of boxes()) for (const spot of [boardToScreen(x, y, view), boardToScreen(x + width, y + height, view)]) {
			expect(spot.x).toBeGreaterThan(200);
			expect(spot.x).toBeLessThan(1000);
			expect(spot.y).toBeGreaterThan(0);
			expect(spot.y).toBeLessThan(600);
		}
		boardStore.deleteElements(['b']);
		expect(viewOfAll(boxes(), room).zoom).toBe(1);
	});

	test('counts paint, and nothing that is hidden', () => {
		put(thing('a'));
		const layers: Any[] = [{ id: get(boardStore).activeLayerId, visible: false }, { id: 'paint', mode: 'raster' }, { id: 'hidden', mode: 'raster', visible: false }];
		expect(boxesOnBoard(get(boardStore).elements, layers, (id) => ({ x: 1, y: 2, width: 3, height: id.length }))).toEqual([{ x: 1, y: 2, width: 3, height: 5 }]);
		expect(viewOfAll([], room)).toEqual({ x: 0, y: 0, zoom: 1 });
	});

	test('zooms in round steps around the middle of what one sees', () => {
		expect([nextZoom(1, true), nextZoom(1, false), nextZoom(0.9, true), nextZoom(10, true), nextZoom(0.02, false)]).toEqual([1.25, 0.75, 1, 10, 0.02]);
		const before = { x: 30, y: 40, zoom: 1 }, after = zoomedTo(before, 4, room), middle = { x: 600, y: 300 };
		expect([middle.x / after.zoom + after.x, middle.y / after.zoom + after.y]).toEqual([630, 340]);
	});
});
