import { writable, get } from 'svelte/store';
import type { WhiteboardLayer } from './boardTypes';
import { getElementBBox, type BBox } from './coords';
import type { BoardElement } from './elementTypes';

// Things snap to each other: a side or the middle of what is dragged to a side or the middle of something near it.

const KEPT = 'wabi:board:snap';
const kept = (): boolean => { try { return localStorage.getItem(KEPT) !== 'off'; } catch { return true; } };
/** Whether things snap for this person, on this device. */
export const snapping = writable(kept());
export function setSnapping(on: boolean): void {
	snapping.set(on);
	try { localStorage.setItem(KEPT, on ? 'on' : 'off'); } catch { /* then until the page is left */ }
}
/** Ctrl does the other thing for as long as it is held. */
export const snapsNow = ({ ctrlKey }: { ctrlKey: boolean }): boolean => get(snapping) !== ctrlKey;

/** A line that shows what is in line now. `axis` 'x': it stands upright at that x. */
export interface Guide {
	axis: 'x' | 'y';
	at: number;
	from: number;
	to: number;
}

/** Nothing snaps to a line drawn by hand. A page of handwriting would hold everything back. */
const HOLDS: ReadonlySet<string> = new Set(['rect', 'ellipse', 'text', 'code', 'image', 'math', 'flow-node']);
export const canSnap = (el: BoardElement): boolean => HOLDS.has(el.type);

/** So close it snaps, and so far away something may be, both on screen. */
const REACH = 6, NEAR = 1200;
const SIDE = { x: 'width', y: 'height' } as const, ACROSS = { x: 'y', y: 'x' } as const;
const PARTS = [0, 0.5, 1];

/** Moves a box by the little that is missing. `x` and `y` say what of it may snap: 0 its start, 0.5 its middle, 1 its end. */
export type Snap = (box: BBox, x?: number[], y?: number[]) => { dx: number; dy: number; guides: Guide[] };

export function snapTo(elements: BoardElement[], layers: WhiteboardLayer[], moved: ReadonlySet<string>, zoom: number): Snap {
	const hidden = new Set(layers.filter(({ visible }) => visible === false).map(({ id }) => id));
	const all = elements.filter((el) => canSnap(el) && !moved.has(el.id) && !hidden.has(el.layerId)).map(getElementBBox);
	const reach = REACH / zoom, near = NEAR / zoom;
	return (box, x = PARTS, y = PARTS) => {
		const around = all.filter((one) => one.x < box.x + box.width + near && one.x + one.width > box.x - near && one.y < box.y + box.height + near && one.y + one.height > box.y - near);
		const missing = (axis: 'x' | 'y', parts: number[]): number | null => {
			let least: number | null = null;
			for (const one of around) for (const to of PARTS) for (const part of parts) {
				const by = one[axis] + to * one[SIDE[axis]] - box[axis] - part * box[SIDE[axis]];
				if (Math.abs(by) <= reach && (least === null || Math.abs(by) < Math.abs(least))) least = by;
			}
			return least;
		};
		const dx = missing('x', x), dy = missing('y', y), there = { ...box, x: box.x + (dx ?? 0), y: box.y + (dy ?? 0) };
		const lines = (axis: 'x' | 'y', parts: number[]): Guide[] => {
			const across = ACROSS[axis], found = new Map<number, Guide>();
			for (const one of around) for (const to of PARTS) for (const part of parts) {
				const at = there[axis] + part * there[SIDE[axis]];
				if (Math.abs(one[axis] + to * one[SIDE[axis]] - at) > 0.01) continue;
				const { from, to: end } = found.get(part) ?? { from: there[across], to: there[across] + there[SIDE[across]] };
				found.set(part, { axis, at, from: Math.min(from, one[across]), to: Math.max(end, one[across] + one[SIDE[across]]) });
			}
			return [...found.values()];
		};
		return { dx: dx ?? 0, dy: dy ?? 0, guides: [...(dx === null ? [] : lines('x', x)), ...(dy === null ? [] : lines('y', y))] };
	};
}
