import { bar, INTO_TIP, outline, TIP, tokenPath, TOKENS, type Token } from '$lib/flow/signs';
import { contrastRatio, mixHex, toHex } from '$lib/theme/roles';
import type { BoardElement, FlowLinkElement, FlowNodeElement } from './elementTypes';
import { FLOW_LINK_LABEL_SIZE, flowCurveOf, flowCurvePoint, flowLabelSpot, flowLinkLabelHalfWidth, flowLinkWords, flowSpots, isFlowLink, isFlowNode, readFlowMap, type FlowCurve, type FlowMap, type FlowSpot } from './flowMap';
import { startFlow, type FlowState } from './flowSim';

// ---------------------------------------------------------------------------
// What flow maps look like: the signs of `$lib/flow/signs`, in thin lines on the
// paper of the board. One list of shapes, drawn on a canvas or written as SVG.
// ---------------------------------------------------------------------------

const SELECT = '#6366f1';
export const FLOW_FONT = 'ui-sans-serif, system-ui, sans-serif';

/** What is drawn with on one colour of paper. */
interface Inks {
	text: string;
	/** Lines, amounts and every other small word. */
	mute: string;
	warn: string;
	alert: string;
	/** What travels: a colour and a form for each thing. */
	tokens: readonly string[];
}
const ON_LIGHT = { text: '#1f2937', warn: '#92400e', alert: '#b91c1c', tokens: ['#0f766e', '#b45309', '#7e22ce', '#1d4ed8'] };
const ON_DARK = { text: '#eef2f4', warn: '#fcd34d', alert: '#fca5a5', tokens: ['#2dd4bf', '#fbbf24', '#d8b4fe', '#93c5fd'] };
const inks = new Map<string, Inks>();

function inksOn(paper: string): Inks {
	let known = inks.get(paper);
	if (!known) {
		const set = contrastRatio(ON_LIGHT.text, paper) >= contrastRatio(ON_DARK.text, paper) ? ON_LIGHT : ON_DARK;
		const mute = mixHex(set.text, paper, 0.3);
		// On paper of a middling grey there is nothing between the ink and what nobody can read.
		const legible = (color: string) => (contrastRatio(color, paper) >= 3 ? color : set.text);
		known = { text: set.text, mute: contrastRatio(mute, paper) >= 4.5 ? mute : set.text, warn: legible(set.warn), alert: legible(set.alert), tokens: set.tokens.map(legible) };
		// Whoever drags through a colour field passes hundreds of them.
		if (inks.size > 50) inks.clear();
		inks.set(paper, known);
	}
	return known;
}

type FlowShape =
	/** A path around (x, y). */
	| { k: 'path'; d: string; x: number; y: number; fill?: string; stroke?: string; sw?: number }
	| { k: 'text'; text: string; x: number; y: number; size: number; weight: number; fill: string; align: 'left' | 'center'; /** The paper around the letters, so that no line runs through them. */ halo?: string }
	| { k: 'curve'; c: FlowCurve; stroke: string; sw: number };

type Measure = (text: string, size: number, weight: number) => number;
const guess: Measure = (text, size) => text.length * size * 0.56;

const fontOf = (size: number, weight: number) => `${weight} ${size}px ${FLOW_FONT}`;
const LINE = 1.6;

/** Breaks between words where it can, and ends in "…" where it must. */
export function fitFlowLabel(text: string, width: number, lines: number, measure: (text: string) => number): string[] {
	const out: string[] = [];
	let rest = text.replace(/\s+/g, ' ').trim();
	while (rest && out.length < lines) {
		if (measure(rest) <= width) {
			out.push(rest);
			return out;
		}
		const last = out.length === lines - 1;
		const chars = [...rest];
		let fits = 0;
		while (fits < chars.length && measure(chars.slice(0, fits + 1).join('') + (last ? '…' : '')) <= width) fits++;
		fits = Math.max(1, fits);
		if (last) {
			out.push(`${chars.slice(0, fits).join('').trimEnd()}…`);
			return out;
		}
		const head = chars.slice(0, fits).join('');
		const space = chars[fits] === ' ' ? head.length : head.lastIndexOf(' ');
		const cut = space > 0 ? space : head.length;
		out.push(rest.slice(0, cut).trimEnd());
		rest = rest.slice(cut).trimStart();
	}
	return out;
}

// ---------------------------------------------------------------------------
// The numbers, and what else is different from one moment to the next
// ---------------------------------------------------------------------------

/** One part as it stands right now. */
interface FlowSight {
	spot: FlowSpot;
	/** The number in a circle. */
	inside: string;
	/** A small grey line by the name. */
	beside: string;
}

/** All that is needed to draw a map: its signs, and the paper they are on. */
export interface FlowLook {
	paper: string;
	parts: ReadonlyMap<string, FlowSight>;
}

let mostWords = (limit: number): string => `≤ ${limit}`;
/** How "9 at most" is said, in the language of whoever looks at the board. */
export function setFlowMostWords(say: (limit: number) => string): void {
	mostWords = say;
	resting = new WeakMap();
}

function sights(map: FlowMap, spots: ReadonlyMap<string, FlowSpot>, state: FlowState): Map<string, FlowSight> {
	const parts = new Map<string, FlowSight>();
	for (const [id, spot] of spots) {
		const part = map.parts.get(id);
		if (!part) {
			parts.set(id, { spot, inside: '', beside: '' });
		} else if (part.role === 'source') {
			parts.set(id, { spot, inside: '', beside: `+${part.rate}` });
		} else if (part.role === 'step') {
			const ins = map.ins.get(id) ?? [];
			const needed = ins.reduce((sum, link) => sum + link.amount, 0);
			const held = ins.reduce((sum, link) => sum + Math.min(link.amount, state.held.get(link.id) ?? 0), 0);
			parts.set(id, { spot, inside: '', beside: needed ? `${held} / ${needed}` : '' });
		} else {
			const have = state.have.get(id) ?? (part.role === 'store' ? part.start : 0);
			if (part.role === 'exit') parts.set(id, { spot, inside: '', beside: have ? String(have) : '' });
			else parts.set(id, { spot, inside: String(have), beside: part.role === 'store' && part.limit !== Infinity ? mostWords(part.limit) : '' });
		}
	}
	return parts;
}

let resting = new WeakMap<readonly BoardElement[], FlowLook>();

/** The map on this paper: as a run stands, or as it starts. */
export function flowLook(elements: readonly BoardElement[], under = '', state?: FlowState | null): FlowLook {
	const paper = toHex(under) ?? '#ffffff';
	if (state) {
		const map = readFlowMap(elements);
		return { paper, parts: sights(map, flowSpots(elements), state) };
	}
	const known = resting.get(elements);
	if (known?.paper === paper) return known;
	const map = readFlowMap(elements);
	const look = { paper, parts: known?.parts ?? sights(map, flowSpots(elements), startFlow(map)) };
	resting.set(elements, look);
	return look;
}

/** Part of what says that a layer has to be drawn again. */
export function flowDrawKey(el: BoardElement, look: FlowLook): string {
	if (isFlowNode(el)) {
		const sight = look.parts.get(el.id);
		return sight ? `:${sight.inside},${sight.beside},${sight.spot.side},${sight.spot.turn ?? ''},${look.paper}` : '';
	}
	const c = flowCurveOf(el);
	return c ? `:${c.x1},${c.y1},${c.cx},${c.cy},${c.x2},${c.y2},${look.paper}` : '';
}

// ---------------------------------------------------------------------------
// Parts and links
// ---------------------------------------------------------------------------

/** The name of a part and its small line, one under the other, and where a further line would stand. */
function wordsOf(el: FlowNodeElement, { spot, beside }: FlowSight, paper: string, measure: Measure): { shapes: FlowShape[]; foot: { x: number; y: number; align: 'left' | 'center' } } {
	const ink = inksOn(paper);
	const step = spot.form === 'step';
	// Words grow with a large sign, but a small one keeps words that can be read.
	const by = Math.min(4, Math.max(1, spot.scale));
	const size = (step ? 12 : 13) * by;
	const line = size * 1.25;
	const small = 12 * by;
	const width = spot.side === 'right' ? Math.max(84, Math.abs(el.width) * 0.6) : Math.max(60, Math.abs(el.width));
	const rows = fitFlowLabel(typeof el.label === 'string' ? el.label : '', width, 2, (text) => measure(text, size, 400)).map((text) => ({ text, size, high: line, fill: step ? ink.mute : ink.text }));
	if (beside) rows.push({ text: beside, size: small, high: small * 1.3, fill: ink.mute });
	const high = rows.reduce((sum, row) => sum + row.high, 0);
	const align = spot.side === 'right' ? 'left' : 'center';
	const x = spot.side === 'right' ? spot.x + spot.w + 10 * by : spot.x;
	const gap = 7 * by;
	// A triangle that points up has more room over it than its height says.
	let y = spot.side === 'right' ? spot.y - high / 2 : spot.side === 'above' ? spot.y - spot.h - gap * 0.6 - high : spot.y + spot.h + gap;
	const shapes = rows.map((row): FlowShape => {
		y += row.high;
		return { k: 'text', text: row.text, x, y: y - row.high / 2, size: row.size, weight: 400, fill: row.fill, align, halo: paper };
	});
	return { shapes, foot: { x, y: spot.side === 'above' ? spot.y + spot.h + gap : y, align } };
}

function nodeShapes(el: FlowNodeElement, sight: FlowSight | undefined, paper: string, measure: Measure): FlowShape[] {
	if (!sight) return [];
	const { spot, inside } = sight;
	const { form, x, y, w, h, turn } = spot;
	const ink = inksOn(paper);
	const sw = LINE * Math.min(3, Math.max(1, spot.scale));
	const shapes: FlowShape[] = [{ k: 'path', d: outline(form, w, h, turn), x, y, fill: paper, stroke: ink.text, sw }];
	if (form === 'step') shapes.push({ k: 'path', d: bar(w, h, turn), x, y, stroke: ink.text, sw });
	if (inside) {
		const size = 20 * spot.scale;
		const wide = measure(inside, size, 600);
		shapes.push({ k: 'text', text: inside, x, y, size: Math.round(size * Math.min(1, (w * 1.6) / (wide || 1)) * 10) / 10, weight: 600, fill: ink.text, align: 'center' });
	}
	return [...shapes, ...wordsOf(el, sight, paper, measure).shapes];
}

function linkShapes(el: FlowLinkElement, paper: string): FlowShape[] {
	const c = flowCurveOf(el);
	if (!c) return [];
	const ink = inksOn(paper);
	const angle = Math.atan2(c.y2 - c.cy, c.x2 - c.cx);
	const [cos, sin] = [Math.cos(angle), Math.sin(angle)];
	const long = Math.min(TIP.flow, Math.hypot(c.x2 - c.x1, c.y2 - c.y1) / 2);
	// The line stops inside its tip, so that its blunt end does not stick out.
	const end = { ...c, x2: c.x2 - (long - INTO_TIP) * cos, y2: c.y2 - (long - INTO_TIP) * sin };
	const side = (by: number) => `${num((-long * cos) + by * sin)} ${num((-long * sin) - by * cos)}`;
	const shapes: FlowShape[] = [
		{ k: 'curve', c: end, stroke: ink.mute, sw: LINE },
		{ k: 'path', d: `M0 0L${side(long / 2)}L${side(-long / 2)}Z`, x: c.x2, y: c.y2, fill: ink.mute }
	];
	const text = flowLinkWords(el);
	if (text) shapes.push({ k: 'text', text, ...flowLabelSpot(c, flowLinkLabelHalfWidth(el)), size: FLOW_LINK_LABEL_SIZE, weight: 400, fill: ink.mute, align: 'center', halo: paper });
	return shapes;
}

// ---------------------------------------------------------------------------
// Canvas
// ---------------------------------------------------------------------------

const paths = new Map<string, Path2D>();

function paint(ctx: CanvasRenderingContext2D, shapes: readonly FlowShape[]): void {
	ctx.lineJoin = 'round';
	ctx.lineCap = 'round';
	for (const s of shapes) {
		if (s.k === 'path') {
			let path = paths.get(s.d);
			if (!path) {
				if (paths.size > 500) paths.clear();
				paths.set(s.d, (path = new Path2D(s.d)));
			}
			ctx.save();
			ctx.translate(s.x, s.y);
			if (s.fill) { ctx.fillStyle = s.fill; ctx.fill(path); }
			if (s.stroke) { ctx.strokeStyle = s.stroke; ctx.lineWidth = s.sw ?? LINE; ctx.stroke(path); }
			ctx.restore();
		} else if (s.k === 'text') {
			ctx.font = fontOf(s.size, s.weight);
			ctx.textAlign = s.align;
			ctx.textBaseline = 'middle';
			if (s.halo) { ctx.strokeStyle = s.halo; ctx.lineWidth = s.size * 0.4; ctx.strokeText(s.text, s.x, s.y); }
			ctx.fillStyle = s.fill;
			ctx.fillText(s.text, s.x, s.y);
		} else {
			ctx.strokeStyle = s.stroke;
			ctx.lineWidth = s.sw;
			ctx.beginPath();
			ctx.moveTo(s.c.x1, s.c.y1);
			ctx.quadraticCurveTo(s.c.cx, s.c.cy, s.c.x2, s.c.y2);
			ctx.stroke();
		}
	}
}

const measureOn = (ctx: CanvasRenderingContext2D): Measure => (text, size, weight) => {
	ctx.font = fontOf(size, weight);
	return ctx.measureText(text).width;
};

/** Draws one part or one laid out link where it stands on the board. */
export function drawFlowElement(ctx: CanvasRenderingContext2D, el: BoardElement, look: FlowLook): void {
	if (isFlowNode(el)) paint(ctx, nodeShapes(el, look.parts.get(el.id), look.paper, measureOn(ctx)));
	else if (isFlowLink(el)) paint(ctx, linkShapes(el, look.paper));
}

/** The words alone, for the top: the frame around a selected part runs through them. */
export function drawFlowWords(ctx: CanvasRenderingContext2D, el: FlowNodeElement, look: FlowLook): void {
	const sight = look.parts.get(el.id);
	if (sight) paint(ctx, wordsOf(el, sight, look.paper, measureOn(ctx)).shapes);
}

/** A selected link has no box to drag, so the line itself is marked. */
export function drawFlowLinkSelected(ctx: CanvasRenderingContext2D, link: BoardElement): void {
	const c = flowCurveOf(link);
	if (!c) return;
	ctx.save();
	ctx.globalAlpha = 0.45;
	paint(ctx, [{ k: 'curve', c, stroke: SELECT, sw: 9 }]);
	ctx.restore();
}

/**
 * Which thing each link carries, as a number. What goes into a store and what comes out of it is the
 * same, whatever it is called on the way: "3 cards" in, "1 card" out. A source and a step make something new.
 */
export function flowThings(links: readonly FlowLinkElement[], nodes: readonly FlowNodeElement[]): Map<string, number> {
	const stores = new Set(nodes.filter((el) => el.role !== 'source' && el.role !== 'step').map((el) => el.id));
	const same = new Map<string, string>();
	const first = (key: string): string => {
		let at = key;
		while (same.has(at)) at = same.get(at)!;
		return at;
	};
	const join = (a: string, b: string) => { if (first(a) !== first(b)) same.set(first(b), first(a)); };
	const keyOf = (el: FlowLinkElement) => `link ${el.id}`;
	for (const el of links) {
		const name = typeof el.resource === 'string' ? el.resource.trim().toLowerCase() : '';
		if (name) join(`name ${name}`, keyOf(el));
		if (stores.has(el.fromId)) join(`part ${el.fromId}`, keyOf(el));
		if (stores.has(el.toId)) join(`part ${el.toId}`, keyOf(el));
	}
	const numbers = new Map<string, number>();
	return new Map(links.map((el) => {
		const key = first(keyOf(el));
		return [el.id, numbers.get(key) ?? numbers.set(key, numbers.size).get(key)!];
	}));
}

/** Never more than this many dots on one link: the numbers say how much it was. */
const MAX_DOTS = 5;

/** `along` runs from 0 to 1 while a round is on its way. */
export function drawFlowDots(ctx: CanvasRenderingContext2D, links: readonly BoardElement[], moved: ReadonlyMap<string, number>, things: ReadonlyMap<string, number>, along: number, paper: string): void {
	const ink = inksOn(paper);
	for (const el of links) {
		if (!isFlowLink(el)) continue;
		const c = flowCurveOf(el);
		const n = Math.min(MAX_DOTS, moved.get(el.id) ?? 0);
		if (!c || !n) continue;
		const thing = things.get(el.id) ?? 0;
		const token: Token = TOKENS[thing] ?? 'plain';
		for (let i = 0; i < n; i++) {
			// One after the other, and all of them there at the end.
			const lag = n > 1 ? (i / (n - 1)) * 0.4 : 0;
			const t = Math.min(1, Math.max(0, (along - lag) / (1 - (n > 1 ? 0.4 : 0))));
			if (t <= 0 || t >= 1) continue;
			paint(ctx, [{ k: 'path', d: tokenPath(token), ...flowCurvePoint(c, t * t * (3 - 2 * t)), fill: ink.tokens[thing] ?? ink.mute, stroke: paper, sw: 1.5 }]);
		}
	}
}

export interface FlowHint { text: string; tone: 'warn' | 'alert' }

/** A word of warning under the name of a part. It stays readable when the board is zoomed out. */
export function drawFlowHints(ctx: CanvasRenderingContext2D, el: FlowNodeElement, hints: readonly FlowHint[], look: FlowLook, zoom: number): void {
	const sight = look.parts.get(el.id);
	if (!sight) return;
	const { foot } = wordsOf(el, sight, look.paper, measureOn(ctx));
	const size = Math.max(12, 10 / zoom);
	paint(ctx, hints.map(({ text, tone }, i): FlowShape => ({ k: 'text', text, x: foot.x, y: foot.y + size * 1.3 * (i + 0.5), size, weight: 600, fill: inksOn(look.paper)[tone], align: foot.align, halo: look.paper })));
}

// ---------------------------------------------------------------------------
// The handle that pulls out a link
// ---------------------------------------------------------------------------

/** Beside the sign, or under it where its name stands beside it. A step has it at its tip. */
export function flowHandleOf({ x, y, h, scale, side, turn }: FlowSpot): { x: number; y: number } {
	if (turn === 'up') return { x, y: y - h - 18 * scale };
	if (side === 'right') return { x, y: y + h + 18 * scale };
	return { x: x + 52 * scale * (turn === 'left' ? -1 : 1), y };
}
/** Whether a press there pulls a link out. The sign itself stays free to be moved, however small it is drawn. */
export function onFlowHandle(spot: FlowSpot, x: number, y: number, zoom: number): boolean {
	const handle = flowHandleOf(spot);
	const beside = Math.abs(x - spot.x) > spot.w || Math.abs(y - spot.y) > spot.h;
	return beside && Math.hypot(x - handle.x, y - handle.y) <= Math.min(18 / zoom, 44 * spot.scale);
}
export const canGive = (el: FlowNodeElement): boolean => el.role !== 'exit' && el.role !== 'goal';

export function drawFlowHandle(ctx: CanvasRenderingContext2D, spot: FlowSpot, zoom: number): void {
	const { x, y } = flowHandleOf(spot);
	const r = Math.min(9 / zoom, 15 * spot.scale);
	const at = (n: number) => num(n * r);
	paint(ctx, [
		{ k: 'path', d: outline('store', r, r), x, y, fill: SELECT, stroke: '#ffffff', sw: r / 4.5 },
		{ k: 'path', d: `M${at(-0.4)} 0H${at(0.4)}M${at(0.08)} ${at(-0.32)}L${at(0.4)} 0L${at(0.08)} ${at(0.32)}`, x, y, stroke: '#ffffff', sw: r / 8 }
	]);
}

// ---------------------------------------------------------------------------
// SVG
// ---------------------------------------------------------------------------

function num(n: number): string {
	return String(Math.round(n * 100) / 100 || 0);
}
const xml = (text: string) => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** The same drawing as SVG, moved by (-vx, -vy). */
export function flowElementToSvg(el: BoardElement, look: FlowLook, vx: number, vy: number): string {
	const paper = xml(look.paper);
	const shapes = isFlowNode(el) ? nodeShapes(el, look.parts.get(el.id), look.paper, guess) : isFlowLink(el) ? linkShapes(el, look.paper) : [];
	const X = (n: number) => num(n - vx);
	const Y = (n: number) => num(n - vy);
	const colour = (value: string) => (value === look.paper ? paper : value);
	return shapes.map((s) => {
		switch (s.k) {
			case 'path': return `<path transform="translate(${X(s.x)} ${Y(s.y)})" d="${s.d}" fill="${s.fill ? colour(s.fill) : 'none'}"${s.stroke ? ` stroke="${colour(s.stroke)}" stroke-width="${num(s.sw ?? LINE)}" stroke-linejoin="round" stroke-linecap="round"` : ''}/>`;
			case 'text': return `<text x="${X(s.x)}" y="${Y(s.y)}" font-family="${FLOW_FONT}" font-size="${num(s.size)}" font-weight="${s.weight}" fill="${s.fill}" dominant-baseline="central"${s.align === 'center' ? ' text-anchor="middle"' : ''}${s.halo ? ` stroke="${paper}" stroke-width="${num(s.size * 0.4)}" stroke-linejoin="round" paint-order="stroke"` : ''}>${xml(s.text)}</text>`;
			case 'curve': return `<path d="M${X(s.c.x1)} ${Y(s.c.y1)}Q${X(s.c.cx)} ${Y(s.c.cy)} ${X(s.c.x2)} ${Y(s.c.y2)}" fill="none" stroke="${s.stroke}" stroke-width="${num(s.sw)}" stroke-linecap="round"/>`;
		}
	}).join('\n');
}
