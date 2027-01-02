import { edge, FORM_OF, gapAt, halfOf, port, type Form, type Point, type Standing, type Turn } from '$lib/flow/signs';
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

/** One of nothing in particular needs no words: a line alone means one. */
export const flowLinkWords = (el: FlowLinkElement): string => {
	const text = flowLinkLabel(el);
	return text === '1' ? '' : text;
};
export const FLOW_LINK_LABEL_SIZE = 12;
/** Wide enough for any label without measuring text, which needs a canvas. */
export const flowLinkLabelHalfWidth = (el: FlowLinkElement): number => {
	const { length } = flowLinkWords(el);
	return length ? (length * FLOW_LINK_LABEL_SIZE * 0.6) / 2 + 3 : 0;
};

/** The middle of the words beside a line: over one that runs to the side, right of one that runs down, outside of a bend. */
export function flowLabelSpot(c: FlowCurve, half: number): { x: number; y: number } {
	const mid = flowCurvePoint(c, 0.5);
	const dx = c.x2 - c.x1;
	const dy = c.y2 - c.y1;
	const long = Math.hypot(dx, dy) || 1;
	const nx = dy / long;
	const ny = -dx / long;
	const bend = (c.cx - (c.x1 + c.x2) / 2) * nx + (c.cy - (c.y1 + c.y2) / 2) * ny;
	const other = Math.abs(bend) > 1 ? bend < 0 : Math.abs(ny) > 0.3 ? ny > 0 : nx < 0;
	const away = (Math.abs(nx) * (half + 6) + Math.abs(ny) * 13) * (other ? -1 : 1);
	return { x: mid.x + nx * away, y: mid.y + ny * away };
}

// ---------------------------------------------------------------------------
// Where the signs stand
// ---------------------------------------------------------------------------

/** The sign of a part: its middle, its size, and where there is room for its name. */
export interface FlowSpot extends Standing {
	form: Form;
	/** 1 for a part as it is put down. */
	scale: number;
	side: 'below' | 'above' | 'right';
}

const spots = new WeakMap<readonly BoardElement[], ReadonlyMap<string, FlowSpot>>();

/** Every part of the board with the way its lines run. What is stored of a part stays as it is. */
export function flowSpots(elements: readonly BoardElement[]): ReadonlyMap<string, FlowSpot> {
	const known = spots.get(elements);
	if (known) return known;
	const nodes = new Map<string, FlowNodeElement>();
	for (const el of elements) if (isFlowNode(el)) nodes.set(el.id, el);
	const middle = (el: FlowNodeElement) => ({ x: el.x + el.width / 2, y: el.y + el.height / 2 });
	/** By part, the way to the other end of each of its lines. */
	const ways = new Map<string, { x: number; y: number; out: boolean }[]>();
	if (nodes.size) for (const el of elements) {
		if (!isFlowLink(el)) continue;
		const from = nodes.get(el.fromId);
		const to = nodes.get(el.toId);
		if (!from || !to || from === to) continue;
		const x = middle(to).x - middle(from).x;
		const y = middle(to).y - middle(from).y;
		(ways.get(from.id) ?? ways.set(from.id, []).get(from.id)!).push({ x, y, out: true });
		(ways.get(to.id) ?? ways.set(to.id, []).get(to.id)!).push({ x: -x, y: -y, out: false });
	}
	const result = new Map<string, FlowSpot>();
	for (const el of nodes.values()) result.set(el.id, spotOf(el, ways.get(el.id) ?? []));
	spots.set(elements, result);
	return result;
}

function spotOf(el: FlowNodeElement, ways: readonly { x: number; y: number; out: boolean }[]): FlowSpot {
	const form = FORM_OF[FLOW_ROLES.includes(el.role) ? el.role : 'store'];
	const scale = Math.min(12, Math.max(0.25, Math.min(Math.abs(el.height) / FLOW_NODE_HEIGHT, Math.abs(el.width) / 120)));
	let turn: Turn | undefined;
	if (form === 'step') {
		// The way things run through it: on from where they come and, a little more, to where they go.
		const sum = (of: (way: { x: number; y: number }) => number) => ways.reduce((all, way) => all + (of(way) / (Math.hypot(way.x, way.y) || 1)) * (way.out ? 1.1 : -1), 0);
		const x = sum((way) => way.x);
		const y = sum((way) => way.y);
		turn = Math.abs(y) > Math.abs(x) ? (y > 0 ? 'down' : 'up') : x < 0 ? 'left' : 'right';
	}
	const [w, h] = halfOf(form, turn).map((half) => half * scale);
	const name = Math.min(Math.abs(el.width) / 2, (typeof el.label === 'string' ? el.label.length : 0) * 3.4) + 5;
	/** A line runs through the words if they stand over (-1) or under (1) the sign. */
	const crossed = (dir: 1 | -1) => ways.some(({ x, y }) => y * dir > 0 && (Math.abs(x) / Math.abs(y)) * (h + 14) < name);
	const side = form === 'source' ? (crossed(-1) ? 'right' : 'above') : turn === 'down' || turn === 'up' ? 'right' : !crossed(1) ? 'below' : crossed(-1) ? 'right' : 'above';
	return { form, scale, side, x: el.x + el.width / 2, y: el.y + el.height / 2, w, h, ...(turn ? { turn } : {}) };
}

/** Whether there is a sign at this place. Around it a link may be nearer, but never on it. */
export function onFlowSign(elements: readonly BoardElement[], px: number, py: number): boolean {
	for (const { x, y, w, h } of flowSpots(elements).values()) if (Math.abs(px - x) <= w && Math.abs(py - y) <= h) return true;
	return false;
}

/** How far apart links between the same two parts bend. */
const BOW = 96;

function curveBetween(from: FlowSpot, to: FlowSpot, bow: number): FlowCurve {
	const pa = port(from, to, true);
	const pb = port(to, from, false);
	const a: Point = pa ?? [from.x, from.y];
	const b: Point = pb ?? [to.x, to.y];
	const len = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
	const cx = (a[0] + b[0]) / 2 + (-(b[1] - a[1]) / len) * bow;
	const cy = (a[1] + b[1]) / 2 + ((b[0] - a[0]) / len) * bow;
	const out = (pa ? 0 : edge(from.form, from.w, from.h, cx - from.x, cy - from.y, from.turn)) + gapAt(from.form);
	const into = (pb ? 0 : edge(to.form, to.w, to.h, cx - to.x, cy - to.y, to.turn)) + gapAt(to.form);
	// Two signs on top of each other have no room for a line between them.
	const fits = bow || out + into < len;
	const along = ([x, y]: Point, far: number): Point => {
		const long = Math.hypot(cx - x, cy - y) || 1;
		return fits ? [x + ((cx - x) / long) * far, y + ((cy - y) / long) * far] : [x, y];
	};
	const [x1, y1] = along(a, out);
	const [x2, y2] = along(b, into);
	return bow ? { x1, y1, cx, cy, x2, y2 } : { x1, y1, cx: (x1 + x2) / 2, cy: (y1 + y2) / 2, x2, y2 };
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
	const signs = flowSpots(elements);
	const pairs = new Map<string, FlowLinkElement[]>();
	for (const link of links) {
		const key = JSON.stringify([link.fromId, link.toId].sort());
		(pairs.get(key) ?? pairs.set(key, []).get(key)!).push(link);
	}
	const done = new Map<FlowLinkElement, PlacedFlowLink | null>();
	for (const group of pairs.values()) {
		group.sort(byId);
		group.forEach((link, index) => {
			const from = signs.get(link.fromId);
			const to = signs.get(link.toId);
			if (!from || !to || from === to) {
				// Already laid out, and only its parts are not in this list.
				done.set(link, flowCurveOf(link) ? (link as PlacedFlowLink) : null);
				return;
			}
			// Measured in one direction for the pair, so opposite links bend to different sides.
			const side = link.fromId < link.toId ? 1 : -1;
			const curve = curveBetween(from, to, (index - (group.length - 1) / 2) * BOW * side);
			const half = flowLinkLabelHalfWidth(link);
			const bend = flowCurvePoint(curve, 0.5);
			const words = half ? flowLabelSpot(curve, half) : bend;
			const left = Math.min(curve.x1, curve.x2, bend.x, words.x - half) - 10;
			const right = Math.max(curve.x1, curve.x2, bend.x, words.x + half) + 10;
			const top = Math.min(curve.y1, curve.y2, bend.y, words.y - 8) - 10;
			const bottom = Math.max(curve.y1, curve.y2, bend.y, words.y + 8) + 10;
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
