import { get } from 'svelte/store';
import { boardStore } from './boardStore';
import type { FlowNodeElement } from './elementTypes';

/** The part of the board nothing lies over, on screen. `inside`: anything that stands on the board. */
export function freeRoom(inside: Element): { x: number; y: number; width: number; height: number } {
	const stage = inside.closest('.whiteboard-stage') ?? inside;
	const box = stage.getBoundingClientRect();
	// The options card, or the tools alone while it is closed.
	const card = (stage.querySelector('.wb-options') ?? stage.querySelector('.wb-rail') ?? stage).getBoundingClientRect();
	// On a phone they lie along the bottom, and the play bar is at the top.
	if (box.width <= 560) return { x: 0, y: 64, width: box.width, height: Math.max(120, card.top - box.top - 64) };
	const x = card.right - box.left;
	return { x, y: 0, width: Math.max(120, box.width - x), height: Math.max(120, box.height - 64) };
}

/** Moves the board when some of these parts are out of view, and never closer than it is. */
export function showFlow(inside: Element, parts: readonly FlowNodeElement[]): void {
	if (!parts.length) return;
	const { viewport } = get(boardStore);
	const room = freeRoom(inside);
	const margin = 40;
	const left = Math.min(...parts.map((el) => el.x)) - margin;
	const top = Math.min(...parts.map((el) => el.y)) - margin;
	const width = Math.max(...parts.map((el) => el.x + el.width)) + margin - left;
	const height = Math.max(...parts.map((el) => el.y + el.height)) + margin - top;
	const x = viewport.x + room.x / viewport.zoom;
	const y = viewport.y + room.y / viewport.zoom;
	if (left >= x && top >= y && left + width <= x + room.width / viewport.zoom && top + height <= y + room.height / viewport.zoom) return;
	const zoom = Math.max(0.1, Math.min(viewport.zoom, room.width / width, room.height / height));
	boardStore.setViewport({ zoom, x: left + width / 2 - (room.x + room.width / 2) / zoom, y: top + height / 2 - (room.y + room.height / 2) / zoom });
}
