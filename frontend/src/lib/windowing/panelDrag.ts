/**
 * Dragging a companion panel by its header: out of the dock, around the page, onto an edge to fill
 * part of the window, and back onto the rail to dock it. The listeners sit on the document, because
 * a panel leaving the dock is unmounted there and mounted in its window while the drag goes on.
 */
import { get } from 'svelte/store';
import { stubSide } from '$lib/layoutStoreStates';
import { dockPanel, floatPanel } from '$lib/layoutStoreRightPanel';
import { dropTarget, floatingPanel, getViewportRect, getWorkArea, moveFloating, raiseFloating, snapFloating } from './floatingPanelStore';
import { clampRectToViewport, getSnapRect, getSnapZone, resizeRect, type ResizeEdge } from './snapMath';
import type { Rect, SnapZone } from './types';

/** Movement before a press on a header counts as a drag; below it the press is still a click. */
const DRAG_START = 6;
/** How near the rail's inner edge counts as over the rail. */
const DOCK_REACH = 20;
const LIFTED_HEIGHT = 560;

/** Frames (add-ons, video) swallow the pointer, and text would be selected under it. */
function hold(cursor: string): () => void {
	const root = document.documentElement;
	root.dataset.panelDrag = '';
	root.style.setProperty('--panel-drag-cursor', cursor);
	return () => {
		delete root.dataset.panelDrag;
		root.style.removeProperty('--panel-drag-cursor');
	};
}

function track(event: PointerEvent, onMove: (event: PointerEvent) => void, onEnd: (kept: boolean) => void): void {
	const pointer = event.pointerId;
	let frame = 0;
	let last: PointerEvent | null = null;
	const flush = () => { frame = 0; if (last) onMove(last); last = null; };
	const move = (next: PointerEvent) => {
		if (next.pointerId !== pointer) return;
		last = next;
		frame ||= requestAnimationFrame(flush);
	};
	const finish = (kept: boolean) => {
		if (frame) { cancelAnimationFrame(frame); if (kept) flush(); }
		window.removeEventListener('pointermove', move, true);
		window.removeEventListener('pointerup', up, true);
		window.removeEventListener('pointercancel', cancel, true);
		window.removeEventListener('keydown', key, true);
		onEnd(kept);
	};
	const up = (next: PointerEvent) => { if (next.pointerId === pointer) { last = next; if (!frame) flush(); finish(true); } };
	const cancel = (next: PointerEvent) => { if (next.pointerId === pointer) finish(false); };
	const key = (next: KeyboardEvent) => {
		if (next.key !== 'Escape') return;
		next.preventDefault();
		next.stopPropagation();
		finish(false);
	};
	window.addEventListener('pointermove', move, true);
	window.addEventListener('pointerup', up, true);
	window.addEventListener('pointercancel', cancel, true);
	window.addEventListener('keydown', key, true);
}

/** Where the companion would sit if it were dropped now. */
function dockRect(width: number): Rect {
	const area = getWorkArea();
	const taken = Math.min(width, area.width);
	return { x: get(stubSide) === 'left' ? area.x : area.x + area.width - taken, y: area.y, width: taken, height: area.height };
}

function overRail(event: PointerEvent): boolean {
	const viewport = getViewportRect();
	const area = getWorkArea();
	if (area.width === viewport.width) return false;
	return get(stubSide) === 'left' ? event.clientX <= area.x + DOCK_REACH : event.clientX >= area.x + area.width - DOCK_REACH;
}

/**
 * Start from a press on a panel's header. `from` is the docked panel's place on screen, or null for
 * one that already floats. Nothing moves until the pointer does, so a click stays a click.
 */
export function startPanelDrag(id: string, event: PointerEvent, from: Rect | null): void {
	if (event.button !== 0) return;
	const startX = event.clientX;
	const startY = event.clientY;
	const begun = floatingPanel(id);
	let size: { width: number; height: number } | null = null;
	let grabX = 0;
	let grabY = 0;
	let zone: SnapZone | null = null;
	let docking = false;
	let release: (() => void) | null = null;

	const begin = () => {
		const home = from ?? begun?.rect;
		if (!home) return false;
		// A panel that fills part of the window comes away at the size it had before.
		const restored = begun?.snapped ? begun.restore ?? home : home;
		size = { width: restored.width, height: from ? Math.min(restored.height, LIFTED_HEIGHT) : restored.height };
		grabX = Math.min(size.width - 48, ((startX - home.x) / home.width) * size.width);
		grabY = startY - home.y;
		release = hold('grabbing');
		return true;
	};

	track(event, (next) => {
		if (!size) {
			if (Math.hypot(next.clientX - startX, next.clientY - startY) < DRAG_START || !begin()) return;
		}
		if (!size) return;
		const rect = { x: next.clientX - grabX, y: next.clientY - grabY, ...size };
		if (!floatingPanel(id)) {
			if (!floatPanel(id, rect)) return;
		} else moveFloating(id, rect);
		docking = overRail(next);
		const area = getWorkArea();
		zone = docking ? null : getSnapZone(next.clientX, next.clientY, area);
		dropTarget.set(docking ? { kind: 'dock', rect: dockRect(from?.width ?? 304) } : zone ? { kind: 'snap', rect: getSnapRect(zone, area) } : null);
	}, (kept) => {
		release?.();
		dropTarget.set(null);
		if (!size) return;
		if (!kept) {
			// Escape or an interrupted touch: everything goes back to how it was.
			if (from) dockPanel(id);
			else if (begun) { moveFloating(id, begun.restore ?? begun.rect); if (begun.snapped) snapFloating(id, begun.snapped); }
		} else if (docking) dockPanel(id);
		else if (zone) snapFloating(id, zone);
	});
}

export function startPanelResize(id: string, event: PointerEvent, edge: ResizeEdge): void {
	const start = floatingPanel(id);
	if (event.button !== 0 || !start) return;
	event.preventDefault();
	raiseFloating(id);
	const release = hold(`${edge}-resize`);
	const { clientX, clientY } = event;
	track(event, (next) => moveFloating(id, resizeRect(start.rect, edge, next.clientX - clientX, next.clientY - clientY, getViewportRect())), (kept) => {
		release();
		if (!kept) moveFloating(id, start.rect);
	});
}

const STEP = 16;
const ARROWS: Record<string, [number, number]> = { ArrowLeft: [-STEP, 0], ArrowRight: [STEP, 0], ArrowUp: [0, -STEP], ArrowDown: [0, STEP] };

/** Arrow keys on the header move the window; with Shift they size it from its bottom-right corner. */
export function nudgePanel(id: string, event: KeyboardEvent): void {
	const step = ARROWS[event.key];
	const panel = floatingPanel(id);
	if (!step || !panel || event.ctrlKey || event.metaKey || event.altKey) return;
	event.preventDefault();
	const viewport = getViewportRect();
	moveFloating(id, event.shiftKey
		? resizeRect(panel.rect, 'se', step[0], step[1], viewport)
		: clampRectToViewport({ ...panel.rect, x: panel.rect.x + step[0], y: panel.rect.y + step[1] }, viewport));
}

