import type { WhiteboardLayer, WhiteboardViewport } from './boardTypes';
import { clampZoom, getElementBBox, LEAST_ZOOM, type BBox } from './coords';
import type { BoardElement } from './elementTypes';
import { placeFlowLinks } from './flowMap';

// Where everything on a board is, and how to look at it.

const joined = (boxes: BBox[]): BBox | null => {
	if (!boxes.length) return null;
	const x = Math.min(...boxes.map((box) => box.x)), y = Math.min(...boxes.map((box) => box.y));
	return { x, y, width: Math.max(...boxes.map((box) => box.x + box.width)) - x, height: Math.max(...boxes.map((box) => box.y + box.height)) - y };
};

/** Things are replaced and never changed, so the box of each is worked out once. */
const known = new WeakMap<BoardElement, BBox>();
function boxOn(el: BoardElement): BBox {
	const box = known.get(el) ?? getElementBBox(el);
	known.set(el, box);
	return box;
}

/** The boxes of all there is to see. `painted`: the area of a paint layer that has something on it. */
export function boxesOnBoard(elements: BoardElement[], layers: WhiteboardLayer[], painted: (layerId: string) => BBox | null): BBox[] {
	const hidden = new Set(layers.filter(({ visible }) => visible === false).map(({ id }) => id));
	return [
		...placeFlowLinks(elements).filter(({ layerId }) => !hidden.has(layerId)).map(boxOn),
		...layers.filter(({ id, mode }) => mode === 'raster' && !hidden.has(id)).map(({ id }) => painted(id)).filter((box): box is BBox => box !== null)
	];
}

/** Whether any of it is on a screen of this size. */
export const someInView = (boxes: BBox[], { x, y, zoom }: WhiteboardViewport, width: number, height: number): boolean =>
	boxes.some((box) => box.x < x + width / zoom && box.x + box.width > x && box.y < y + height / zoom && box.y + box.height > y);

/** All of it in the middle of `room`, the free part of the screen, and never larger than it was drawn. */
export function viewOfAll(boxes: BBox[], room: BBox, margin = 24): WhiteboardViewport {
	const all = joined(boxes) ?? { x: 0, y: 0, width: 0, height: 0 };
	if (!boxes.length) return { x: 0, y: 0, zoom: 1 };
	const fits = (side: number, free: number) => side ? Math.max(1, free - 2 * margin) / side : 1;
	const zoom = clampZoom(Math.min(1, fits(all.width, room.width), fits(all.height, room.height)));
	return { zoom, x: all.x + all.width / 2 - (room.x + room.width / 2) / zoom, y: all.y + all.height / 2 - (room.y + room.height / 2) / zoom };
}

const STEPS = [LEAST_ZOOM, 0.05, 0.1, 0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4, 6, 8, 10];
/** The next zoom in or out that is a round number. */
export const nextZoom = (zoom: number, closer: boolean): number =>
	(closer ? STEPS.find((step) => step > zoom * 1.02) : STEPS.findLast((step) => step < zoom * 0.98)) ?? clampZoom(closer ? 10 : 0);

/** Another zoom, with the middle of `room` where it is. */
export function zoomedTo(view: WhiteboardViewport, zoom: number, room: BBox): WhiteboardViewport {
	const x = room.x + room.width / 2, y = room.y + room.height / 2;
	return { zoom, x: view.x + x / view.zoom - x / zoom, y: view.y + y / view.zoom - y / zoom };
}
