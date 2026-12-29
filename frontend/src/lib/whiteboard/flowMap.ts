import type { BoardElement, FlowLinkElement, FlowNodeElement, FlowRole } from './elementTypes';

// ---------------------------------------------------------------------------
// Reading a flow map off a board. Pure: no canvas, no store, no Svelte.
// ---------------------------------------------------------------------------

export const FLOW_ROLES: readonly FlowRole[] = ['source', 'store', 'step', 'exit', 'goal'];

export const FLOW_NODE_WIDTH = 184;
export const FLOW_NODE_HEIGHT = 84;

/** Nothing on a map is ever counted higher than this. */
export const FLOW_MAX = 1_000_000;

export interface FlowPart {
	id: string;
	role: FlowRole;
	start: number;
	/** Infinity when the store has no limit. */
	limit: number;
	rate: number;
}

export interface FlowPath {
	id: string;
	from: string;
	to: string;
	amount: number;
}

export interface FlowMap {
	parts: Map<string, FlowPart>;
	/** Usable links only, in id order. */
	links: FlowPath[];
	outs: Map<string, FlowPath[]>;
	ins: Map<string, FlowPath[]>;
}

export const isFlowNode = (el: BoardElement | null | undefined): el is FlowNodeElement => el?.type === 'flow-node';
export const isFlowLink = (el: BoardElement | null | undefined): el is FlowLinkElement => el?.type === 'flow-link';

/** Whole, not negative, not absurd. Board data comes from other people's apps. */
export function flowNumber(value: unknown, fallback: number): number {
	const n = typeof value === 'number' ? value : Number.NaN;
	if (!Number.isFinite(n)) return fallback;
	return Math.min(FLOW_MAX, Math.max(0, Math.floor(n)));
}

export const flowRate = (el: FlowNodeElement): number => flowNumber(el.rate, 1);
export const flowAmount = (el: FlowLinkElement): number => flowNumber(el.amount, 1);
export function flowLimit(el: FlowNodeElement): number {
	const limit = flowNumber(el.limit, 0);
	return limit > 0 ? limit : Infinity;
}
export const flowStart = (el: FlowNodeElement): number => Math.min(flowNumber(el.start, 0), flowLimit(el));

export function canLinkRoles(from: FlowRole, to: FlowRole): boolean {
	return from !== 'exit' && from !== 'goal' && to !== 'source';
}

export function canLink(from: FlowNodeElement | null | undefined, to: FlowNodeElement | null | undefined): boolean {
	return !!from && !!to && from.id !== to.id && canLinkRoles(from.role, to.role);
}

const byId = (a: { id: string }, b: { id: string }) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** The parts and the links that can carry something. Broken links are left out, not repaired. */
export function readFlowMap(elements: readonly BoardElement[]): FlowMap {
	const map: FlowMap = { parts: new Map(), links: [], outs: new Map(), ins: new Map() };
	for (const el of elements) {
		if (!isFlowNode(el) || !FLOW_ROLES.includes(el.role)) continue;
		map.parts.set(el.id, { id: el.id, role: el.role, start: flowStart(el), limit: flowLimit(el), rate: flowRate(el) });
	}
	for (const el of elements) {
		if (!isFlowLink(el)) continue;
		const from = map.parts.get(el.fromId);
		const to = map.parts.get(el.toId);
		const amount = flowAmount(el);
		if (!from || !to || from === to || amount < 1 || !canLinkRoles(from.role, to.role)) continue;
		map.links.push({ id: el.id, from: from.id, to: to.id, amount });
	}
	map.links.sort(byId);
	for (const link of map.links) {
		(map.outs.get(link.from) ?? map.outs.set(link.from, []).get(link.from)!).push(link);
		(map.ins.get(link.to) ?? map.ins.set(link.to, []).get(link.to)!).push(link);
	}
	return map;
}

/** Parts from which nothing can ever reach a Goal or an Exit. */
export function leadsNowhere(map: FlowMap): Set<string> {
	const reaches = new Set<string>();
	const open: string[] = [];
	for (const part of map.parts.values()) {
		if (part.role === 'goal' || part.role === 'exit') {
			reaches.add(part.id);
			open.push(part.id);
		}
	}
	while (open.length) {
		for (const link of map.ins.get(open.pop()!) ?? []) {
			if (reaches.has(link.from)) continue;
			reaches.add(link.from);
			open.push(link.from);
		}
	}
	return new Set([...map.parts.keys()].filter((id) => !reaches.has(id)));
}

/** Links joined to any of these parts. They go when the part goes. */
export function flowLinksTouching(elements: readonly BoardElement[], partIds: ReadonlySet<string>): FlowLinkElement[] {
	return elements.filter((el): el is FlowLinkElement => isFlowLink(el) && (partIds.has(el.fromId) || partIds.has(el.toId)));
}

// ---------------------------------------------------------------------------
// Where links are drawn
// ---------------------------------------------------------------------------

/** One bend: from (x1,y1) towards (cx,cy) to (x2,y2). */
export interface FlowCurve {
	x1: number;
	y1: number;
	cx: number;
	cy: number;
	x2: number;
	y2: number;
}

/** A link with its place worked out. Only for drawing and hit tests, never stored. */
export type PlacedFlowLink = FlowLinkElement & { curve: FlowCurve };

export const flowCurveOf = (el: BoardElement): FlowCurve | null =>
	isFlowLink(el) ? ((el as Partial<PlacedFlowLink>).curve ?? null) : null;

export function flowCurvePoint(c: FlowCurve, t: number): { x: number; y: number } {
	const u = 1 - t;
	return {
		x: u * u * c.x1 + 2 * u * t * c.cx + t * t * c.x2,
		y: u * u * c.y1 + 2 * u * t * c.cy + t * t * c.y2
	};
}

export function distToFlowCurve(c: FlowCurve, px: number, py: number): number {
	let best = Infinity;
	let a = flowCurvePoint(c, 0);
	for (let i = 1; i <= 16; i++) {
		const b = flowCurvePoint(c, i / 16);
		const dx = b.x - a.x;
		const dy = b.y - a.y;
		const len = dx * dx + dy * dy;
		const t = len ? Math.max(0, Math.min(1, ((px - a.x) * dx + (py - a.y) * dy) / len)) : 0;
		best = Math.min(best, Math.hypot(px - a.x - t * dx, py - a.y - t * dy));
		a = b;
	}
	return best;
}

export function flowLinkLabel(el: FlowLinkElement): string {
	const what = typeof el.resource === 'string' ? el.resource.trim() : '';
	return what ? `${flowAmount(el)} ${what}` : String(flowAmount(el));
}

export const FLOW_LINK_LABEL_SIZE = 13;
/** Wide enough for any label without measuring text, which needs a canvas. */
export const flowLinkLabelHalfWidth = (el: FlowLinkElement): number =>
	(flowLinkLabel(el).length * FLOW_LINK_LABEL_SIZE * 0.62) / 2 + 9;

/** How far apart links between the same two parts bend. */
const BOW = 96;

interface Box { x: number; y: number; width: number; height: number }

/** Leaves the box on the way from its middle towards (tx,ty). */
function edgeOf(box: Box, tx: number, ty: number, gap: number): { x: number; y: number } {
	const mx = box.x + box.width / 2;
	const my = box.y + box.height / 2;
	const dx = tx - mx;
	const dy = ty - my;
	const len = Math.hypot(dx, dy);
	if (!len) return { x: mx, y: my };
	const reach = Math.min(
		dx ? (Math.abs(box.width) / 2) / Math.abs(dx) : Infinity,
		dy ? (Math.abs(box.height) / 2) / Math.abs(dy) : Infinity
	);
	const t = Math.min(1, reach + gap / len);
	return { x: mx + dx * t, y: my + dy * t };
}

function curveBetween(from: Box, to: Box, bow: number): FlowCurve {
	const ax = from.x + from.width / 2;
	const ay = from.y + from.height / 2;
	const bx = to.x + to.width / 2;
	const by = to.y + to.height / 2;
	const len = Math.hypot(bx - ax, by - ay) || 1;
	const cx = (ax + bx) / 2 + (-(by - ay) / len) * bow;
	const cy = (ay + by) / 2 + ((bx - ax) / len) * bow;
	const start = edgeOf(from, cx, cy, 3);
	const end = edgeOf(to, cx, cy, 5);
	return { x1: start.x, y1: start.y, cx, cy, x2: end.x, y2: end.y };
}

const placed = new WeakMap<readonly BoardElement[], BoardElement[]>();

/**
 * The same elements with every link laid between its two parts. A link whose
 * part is gone is left out. Boards without links come back untouched.
 */
export function placeFlowLinks<T extends readonly BoardElement[]>(elements: T): BoardElement[] {
	const known = placed.get(elements);
	if (known) return known;
	const result = place(elements);
	placed.set(elements, result);
	return result;
}

function place(elements: readonly BoardElement[]): BoardElement[] {
	const links = elements.filter(isFlowLink);
	if (!links.length) return elements as BoardElement[];
	const boxes = new Map<string, FlowNodeElement>();
	for (const el of elements) if (isFlowNode(el)) boxes.set(el.id, el);

	const pairs = new Map<string, FlowLinkElement[]>();
	for (const link of links) {
		const key = JSON.stringify([link.fromId, link.toId].sort());
		(pairs.get(key) ?? pairs.set(key, []).get(key)!).push(link);
	}
	const done = new Map<FlowLinkElement, PlacedFlowLink | null>();
	for (const group of pairs.values()) {
		group.sort(byId);
		group.forEach((link, index) => {
			const from = boxes.get(link.fromId);
			const to = boxes.get(link.toId);
			if (!from || !to || from === to) {
				// Already laid out, and only its parts are not in this list.
				done.set(link, flowCurveOf(link) ? (link as PlacedFlowLink) : null);
				return;
			}
			// Measured in one direction for the pair, so opposite links bend to different sides.
			const side = link.fromId < link.toId ? 1 : -1;
			const curve = curveBetween(from, to, (index - (group.length - 1) / 2) * BOW * side);
			const mid = flowCurvePoint(curve, 0.5);
			const half = flowLinkLabelHalfWidth(link);
			const left = Math.min(curve.x1, curve.x2, mid.x - half) - 10;
			const right = Math.max(curve.x1, curve.x2, mid.x + half) + 10;
			const top = Math.min(curve.y1, curve.y2, mid.y - 12) - 10;
			const bottom = Math.max(curve.y1, curve.y2, mid.y + 12) + 10;
			done.set(link, { ...link, x: left, y: top, width: right - left, height: bottom - top, curve });
		});
	}
	const out: BoardElement[] = [];
	for (const el of elements) {
		if (!isFlowLink(el)) out.push(el);
		else {
			const link = done.get(el);
			if (link) out.push(link);
		}
	}
	return out;
}
