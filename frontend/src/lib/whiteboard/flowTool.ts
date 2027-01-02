import { get, writable } from 'svelte/store';
import { boardStore } from './boardStore';
import { pickElement } from './coords';
import type { ArrowElement, BoardElement, FlowNodeElement, FlowRole } from './elementTypes';
import { canGive, flowHandleOf, onFlowHandle } from './flowDraw';
import { canLink, flowSpots, isFlowLink, isFlowNode } from './flowMap';
import { edge, gapAt } from '$lib/flow/signs';
import { newFlowLink, newFlowNode } from './flowParts';
import { resolveFlowLayerId } from './layers';
import type { ToolHandler, ToolInteraction, ToolPointerEvent } from './tools';

/** The part a click on empty paper puts down. */
export const flowRole = writable<FlowRole>('source');

/** The name of the selected part is wanted: its field takes the focus. */
export const flowNameWanted = writable(false);

let names: Partial<Record<FlowRole, string>> = {};
/** New parts are called what they are, in the language of whoever puts them down. */
export function setFlowNames(next: Record<FlowRole, string>): void {
	names = next;
}

function mayChange(el: FlowNodeElement): boolean {
	const layer = get(boardStore).layers.find((one) => one.id === el.layerId);
	return !el.locked && layer?.visible !== false && !layer?.locked && !layer?.lockPixels;
}

/** Parts a link can be pulled out of right now. */
export const flowHandleParts = (elements: readonly BoardElement[]): FlowNodeElement[] =>
	elements.filter(isFlowNode).filter((el) => canGive(el) && mayChange(el));

const topZ = (elements: readonly BoardElement[]) => elements.reduce((max, el) => Math.max(max, el.zIndex), 0);

function targetLayer(): string {
	const state = get(boardStore);
	return resolveFlowLayerId(state.layers, state.activeLayerId);
}

export function placeFlowNode(role: FlowRole, cx: number, cy: number): FlowNodeElement {
	const { elements } = get(boardStore);
	const node = newFlowNode(role, names[role] ?? '', cx, cy, targetLayer(), topZ(elements) + 1);
	boardStore.addElement(node);
	if (get(boardStore).elements.some((el) => el.id === node.id)) boardStore.select([node.id]);
	return node;
}

/** Joins two parts, or selects the link that already does. */
export function joinFlowNodes(fromId: string, toId: string): void {
	const { elements } = get(boardStore);
	const from = elements.find((el): el is FlowNodeElement => isFlowNode(el) && el.id === fromId);
	const to = elements.find((el): el is FlowNodeElement => isFlowNode(el) && el.id === toId);
	if (!from || !to || !canLink(from, to)) return;
	const known = elements.find((el) => isFlowLink(el) && el.fromId === fromId && el.toId === toId);
	const link = known ?? newFlowLink(from, to, topZ(elements) + 1);
	if (!known) boardStore.addElement(link);
	boardStore.select([link.id]);
}

/**
 * The flow tool: the round handle of a part pulls out a link, the part itself moves, a link is
 * selected, and empty paper gets the chosen part.
 */
export function createFlowTool(move: (e: ToolPointerEvent) => ToolInteraction): ToolHandler {
	return {
		id: 'flow',
		cursor: 'crosshair',
		onPointerDown(e) {
			const state = get(boardStore);
			const { zoom } = state.viewport;
			const spots = flowSpots(state.elements);
			const away = (el: FlowNodeElement) => Math.hypot(e.boardX - flowHandleOf(spots.get(el.id)!).x, e.boardY - flowHandleOf(spots.get(el.id)!).y);
			const near = flowHandleParts(state.elements)
				.filter((el) => onFlowHandle(spots.get(el.id)!, e.boardX, e.boardY, zoom))
				.sort((a, b) => away(a) - away(b))[0];
			if (near) return pullLink(near, e);

			const hit = pickElement(state.elements.filter((el) => isFlowNode(el) || isFlowLink(el)), e.boardX, e.boardY, 6 / zoom, state.layers);
			if (hit) {
				if (!state.selection.has(hit.id)) boardStore.select([hit.id]);
				return isFlowNode(hit) ? move(e) : null;
			}
			return {
				onPointerMove() {},
				onPointerUp(up) {
					// A drag over empty paper is no click: the hand slipped, or wanted something else.
					if (Math.hypot(up.screenX - e.screenX, up.screenY - e.screenY) > 12) return;
					placeFlowNode(get(flowRole), e.boardX, e.boardY);
				},
				getPreview: () => null,
				getSelectionRect: () => null
			};
		}
	};
}

function pullLink(from: FlowNodeElement, start: ToolPointerEvent): ToolInteraction {
	const target = (e: ToolPointerEvent): FlowNodeElement | null => {
		const state = get(boardStore);
		const under = pickElement(state.elements.filter((el) => isFlowNode(el) && canLink(from, el)), e.boardX, e.boardY, 10 / state.viewport.zoom, state.layers);
		return isFlowNode(under) ? under : null;
	};
	const spots = flowSpots(get(boardStore).elements);
	const origin = flowHandleOf(spots.get(from.id)!);
	let end = { x: start.boardX, y: start.boardY };
	return {
		onPointerMove(e) {
			const to = target(e);
			const spot = to && flowSpots(get(boardStore).elements).get(to.id);
			if (spot) {
				// Up to the sign, as the link will be.
				const [dx, dy] = [origin.x - spot.x, origin.y - spot.y];
				const far = (edge(spot.form, spot.w, spot.h, dx, dy, spot.turn) + gapAt(spot.form)) / (Math.hypot(dx, dy) || 1);
				end = { x: spot.x + dx * far, y: spot.y + dy * far };
			} else end = { x: e.boardX, y: e.boardY };
		},
		onPointerUp(e) {
			const to = target(e);
			if (to) joinFlowNodes(from.id, to.id);
			else boardStore.select([from.id]);
		},
		getPreview(): ArrowElement {
			return {
				...from, type: 'arrow', arrowHead: 'end', strokeColor: '#6366f1', strokeWidth: 3, opacity: 1,
				x: origin.x, y: origin.y, width: end.x - origin.x, height: end.y - origin.y
			};
		},
		getSelectionRect: () => null
	};
}
