import { beforeEach, describe, expect, test } from 'bun:test';
import { get } from 'svelte/store';
import { setSnapping } from './boardSnap';
import { boardStore } from './boardStore';
import { boardToScreen, frameOf, getSelectionHandles, type HandlePosition } from './coords';
import { getToolHandler, type ToolInteraction, type ToolPointerEvent } from './tools';

// What is dragged snaps to the sides and the middle of what is near it, and lines show to what.

globalThis.requestAnimationFrame ??= ((run: () => void) => { run(); return 0; }) as unknown as typeof requestAnimationFrame;
globalThis.cancelAnimationFrame ??= () => {};

type Any = any;
const thing = (id: string, x: number, y: number, more: Any = {}): Any => ({
	id, type: 'rect', x, y, width: 100, height: 40, rotation: 0, zIndex: 1, layerId: get(boardStore).activeLayerId, opacity: 1,
	strokeColor: '#111111', strokeWidth: 2, fillColor: '#ffffff', createdBy: '', updatedAt: 1, locked: false, ...more
});
const add = (...all: Any[]) => { for (const one of all) boardStore.addElement(one); };
const now = (id: string): Any => { const { x, y, width, height } = get(boardStore).elements.find((one) => one.id === id)!; return [x, y, width, height]; };
const at = (x: number, y: number, more: Partial<ToolPointerEvent> = {}): ToolPointerEvent => {
	const on = boardToScreen(x, y, get(boardStore).viewport);
	return { boardX: x, boardY: y, screenX: on.x, screenY: on.y, pressure: 1, shiftKey: false, ctrlKey: false, altKey: false, button: 0, ...more };
};
/** Drags from here by so much. The hand is still down in the answer. */
function drag(tool: Any, x: number, y: number, dx: number, dy: number, more = {}): ToolInteraction {
	const hand = getToolHandler(tool).onPointerDown(at(x, y, more))!;
	hand.onPointerMove(at(x + dx, y + dy, more));
	return hand;
}
const drop = (hand: ToolInteraction, x: number, y: number, more = {}) => hand.onPointerUp(at(x, y, more));
function pull(position: HandlePosition, dx: number, dy: number, more = {}): ToolInteraction {
	const { elements, selection, viewport } = get(boardStore), { x, y } = getSelectionHandles(frameOf(elements.filter(({ id }) => selection.has(id)))!, viewport).find((one) => one.position === position)!;
	const hand = drag('select', x / viewport.zoom + viewport.x, y / viewport.zoom + viewport.y, dx, dy, more);
	hand.onPointerUp(at(0, 0));
	return hand;
}

beforeEach(() => {
	boardStore.setBoardId('snap');
	boardStore.forget('snap');
	boardStore.setViewport({ x: 0, y: 0, zoom: 1 });
});

describe('dragging', () => {
	test('a box snaps to the side and the middle of another, and lines say so until it is let go', () => {
		add(thing('still', 0, 0), thing('moved', 300, 200, { height: 80 }));
		// Its left side is 4 off, its middle 3 lower.
		const hand = drag('select', 350, 240, -296, -217);
		expect(hand.getGuides!()).toEqual([{ axis: 'x', at: 0, from: -20, to: 60 }, { axis: 'x', at: 50, from: -20, to: 60 }, { axis: 'x', at: 100, from: -20, to: 60 }, { axis: 'y', at: 20, from: 0, to: 100 }]);
		drop(hand, 54, 23);
		expect(now('moved')).toEqual([0, -20, 100, 80]);
		boardStore.undo();
		expect(now('moved')).toEqual([300, 200, 100, 80]);
	});

	test('it goes anywhere with Ctrl, and when nothing is near', () => {
		add(thing('still', 0, 0), thing('moved', 300, 200));
		for (const [dx, dy, more] of [[-296, 100, { ctrlKey: true }], [-280, 113, {}]] as [number, number, Any][]) {
			const hand = drag('select', 350, 220, dx, dy, more);
			expect(hand.getGuides!()).toEqual([]);
			drop(hand, 0, 0);
			expect(now('moved')).toEqual([300 + dx, 200 + dy, 100, 40]);
			boardStore.undo();
		}
	});

	test('it is a matter of the screen: closer up it takes a smaller distance', () => {
		add(thing('still', 0, 0), thing('moved', 300, 200));
		boardStore.setViewport({ x: 0, y: 0, zoom: 4 });
		drop(drag('select', 350, 220, -296, 100), 0, 0);
		expect(now('moved')[0]).toBe(4);
	});

	test('handwriting, what is hidden and what goes along hold nothing', () => {
		boardStore.addLayer({ id: 'hidden', name: 'hidden' });
		add(thing('line', 0, 0, { type: 'stroke', points: [{ x: 0, y: 0 }, { x: 100, y: 40 }] }), thing('unseen', 0, 0, { layerId: 'hidden' }), thing('moved', 300, 200), thing('along', 304, 203));
		boardStore.setLayerVisible('hidden', false);
		boardStore.select(['moved', 'along']);
		drop(drag('select', 350, 220, -296, 0), 0, 0);
		expect([now('moved')[0], now('along')[0]]).toEqual([4, 8]);
	});
});

describe('drawing and sizing', () => {
	test('a click draws nothing, and a narrow box does not snap shut', () => {
		add(thing('still', 0, 0));
		boardStore.setViewport({ x: 0, y: 0, zoom: 1 });
		drop(drag('rect', 105, 200, 0, 0), 105, 200);
		expect(get(boardStore).elements).toHaveLength(1);
		const hand = drag('rect', 102, 200, -4, 100);
		expect(hand.getGuides!()).toEqual([]);
		drop(hand, 98, 300);
		expect(get(boardStore).elements.slice(1).map(({ x, width }) => [x, width])).toEqual([[98, 4]]);
	});

	test('from far away a small drag is still a click', () => {
		boardStore.setViewport({ x: 0, y: 0, zoom: 0.1 });
		drop(drag('rect', 100, 200, 10, 10), 110, 210);
		expect(get(boardStore).elements).toEqual([]);
	});

	test('nothing snaps smaller than it can be pulled', () => {
		boardStore.setViewport({ x: 0, y: 0, zoom: 0.5 });
		add(thing('still', 101, 300), thing('sized', 100, 200, { width: 150 }));
		boardStore.select(['sized']);
		pull('e', -300, 0);
		expect(now('sized')).toEqual([100, 200, 8, 40]);
	});

	test('something without a height can be sized beside something it snaps to', () => {
		add(thing('flat', 0, 100, { height: 0 }), thing('still', 103, 103));
		boardStore.select(['flat']);
		pull('se', 2, 2);
		expect(now('flat')).toEqual([0, 100, 103, 0]);
	});

	test('the corner of a new box snaps, and the end of a line does not', () => {
		add(thing('still', 0, 0));
		drop(drag('rect', 300, 200, -203, -157), 97, 43);
		drop(drag('line', 300, 200, -203, -157), 97, 43);
		const [, box, line] = get(boardStore).elements;
		expect([box, line].map(({ x, y, width, height }) => [x, y, width, height])).toEqual([[100, 40, 200, 160], [300, 200, -203, -157]]);
	});

	test('the side that is pulled snaps, and the one across stays', () => {
		add(thing('still', 0, 0), thing('sized', 150, 200));
		boardStore.select(['sized']);
		const hand = pull('w', -47, 0);
		expect(now('sized')).toEqual([100, 200, 150, 40]);
		expect(hand.getGuides!()).toEqual([{ axis: 'x', at: 100, from: 0, to: 240 }]);
	});

	test('of a corner the nearer side does, and the box keeps its shape', () => {
		add(thing('still', 0, 0), thing('sized', 150, 200));
		boardStore.select(['sized']);
		pull('nw', -47, -18.8);
		const [x, y, width, height] = now('sized');
		expect([x, width, x + width, y + height]).toEqual([100, 150, 250, 240]);
		expect(width / height).toBeCloseTo(2.5, 2);
	});

	test('something that is turned is sized as before', () => {
		add(thing('still', 0, 0), thing('sized', 150, 200, { angle: 0.3 }));
		boardStore.select(['sized']);
		expect(pull('e', 20, 0).getGuides!()).toEqual([]);
	});

	test('switched off nothing snaps, and Ctrl does the other thing', () => {
		add(thing('still', 0, 0), thing('sized', 150, 200));
		boardStore.select(['sized']);
		setSnapping(false);
		try {
			expect(pull('w', -47, 0).getGuides!()).toEqual([]);
			expect(now('sized')).toEqual([103, 200, 147, 40]);
			boardStore.undo();
			expect(pull('w', -47, 0, { ctrlKey: true }).getGuides!()).toHaveLength(1);
		} finally {
			setSnapping(true);
		}
	});
});
