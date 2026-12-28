import type { BoardElement, FlowLinkElement, FlowNodeElement, FlowRole } from './elementTypes';
import {
	FLOW_LINK_LABEL_SIZE,
	FLOW_ROLES,
	flowCurveOf,
	flowCurvePoint,
	flowLinkLabel,
	flowLinkLabelHalfWidth,
	isFlowLink,
	isFlowNode,
	readFlowMap,
	type FlowCurve,
	type FlowMap
} from './flowMap';
import { startFlow, type FlowState } from './flowSim';

// ---------------------------------------------------------------------------
// What flow maps look like. One list of shapes, drawn on a canvas or written as SVG.
// ---------------------------------------------------------------------------

/** Dark enough for white icons, and never the only sign: every kind has its own icon. */
export const FLOW_COLORS: Record<FlowRole, string> = {
	source: '#0f766e',
	store: '#1d4ed8',
	step: '#b45309',
	exit: '#4b5563',
	goal: '#7e22ce'
};
/** Readable on white and on dark paper. */
const LINK_COLOR = '#64748b';
const INK = '#1f2937';
const SELECT = '#6366f1';
export const FLOW_FONT = 'ui-sans-serif, system-ui, sans-serif';

/** Drawn on 24 by 24, as lines. */
export const FLOW_ICONS: Record<FlowRole, string> = {
	source: 'M12 21v-9M12 12C12 8 9 5 4 5c0 5 3 7 8 7M12 14c0-3 3-6 8-6 0 4-3 6-8 6',
	store: 'M4 8h16v12H4zM3 4h18v4H3zM10 12h4',
	step: 'M4 7h9M4 17h9M13 4v16l7-8z',
	exit: 'M10 4H5v16h5M10 12h10M16 8l4 4-4 4',
	goal: 'M6 21V4M6 5h12l-3 4 3 4H6'
};

type FlowShape =
	| { k: 'rect'; x: number; y: number; w: number; h: number; r: number; fill?: string; stroke?: string; sw?: number }
	| { k: 'icon'; d: string; x: number; y: number; size: number; stroke: string }
	| { k: 'text'; text: string; x: number; y: number; size: number; weight: number; fill: string; align: 'left' | 'center' }
	| { k: 'curve'; c: FlowCurve; stroke: string; sw: number }
	| { k: 'poly'; points: [number, number][]; fill: string };

type Measure = (text: string, size: number, weight: number) => number;
const guess: Measure = (text, size) => text.length * size * 0.56;

const fontOf = (size: number, weight: number) => `${weight} ${size}px ${FLOW_FONT}`;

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

function nodeShapes(el: FlowNodeElement, figure: string, measure: Measure): FlowShape[] {
	const role: FlowRole = FLOW_ROLES.includes(el.role) ? el.role : 'store';
	const color = FLOW_COLORS[role];
	const x = Math.min(el.x, el.x + el.width);
	const y = Math.min(el.y, el.y + el.height);
	const w = Math.abs(el.width);
	const h = Math.abs(el.height);
	const shapes: FlowShape[] = [{ k: 'rect', x: x + 1, y: y + 1, w: Math.max(0, w - 2), h: Math.max(0, h - 2), r: Math.min(12, h / 4), fill: '#ffffff', stroke: color, sw: 2 }];
	const tile = Math.min(38, h - 16);
	const hasTile = w >= 96 && tile >= 16;
	if (hasTile) {
		shapes.push({ k: 'rect', x: x + 12, y: y + (h - tile) / 2, w: tile, h: tile, r: 9, fill: color });
		shapes.push({ k: 'icon', d: FLOW_ICONS[role], x: x + 12 + tile * 0.2, y: y + (h - tile * 0.6) / 2, size: tile * 0.6, stroke: '#ffffff' });
	}
	const left = hasTile ? x + tile + 22 : x + 10;
	const width = x + w - 10 - left;
	const figureH = figure ? 24 : 0;
	const rows = Math.max(1, Math.floor((h - 14 - figureH) / 17));
	const label = typeof el.label === 'string' ? el.label : '';
	const lines = fitFlowLabel(label, width, rows, (text) => measure(text, 14, 600));
	let top = y + (h - lines.length * 17 - figureH) / 2;
	for (const line of lines) {
		shapes.push({ k: 'text', text: line, x: left, y: top + 8.5, size: 14, weight: 600, fill: INK, align: 'left' });
		top += 17;
	}
	if (figure) shapes.push({ k: 'text', text: fitFlowLabel(figure, width, 1, (text) => measure(text, 19, 700))[0], x: left, y: top + 13, size: 19, weight: 700, fill: color, align: 'left' });
	return shapes;
}

function linkShapes(el: FlowLinkElement): FlowShape[] {
	const c = flowCurveOf(el);
	if (!c) return [];
	const angle = Math.atan2(c.y2 - c.cy, c.x2 - c.cx);
	const head = (turn: number): [number, number] => [c.x2 - 12 * Math.cos(angle + turn), c.y2 - 12 * Math.sin(angle + turn)];
	const mid = flowCurvePoint(c, 0.5);
	const half = flowLinkLabelHalfWidth(el);
	// The line stops inside the arrow head, so that its blunt end does not stick out.
	const end = { ...c, x2: c.x2 - 6 * Math.cos(angle), y2: c.y2 - 6 * Math.sin(angle) };
	return [
		{ k: 'curve', c: end, stroke: LINK_COLOR, sw: 2.5 },
		{ k: 'poly', points: [[c.x2, c.y2], head(0.45), head(-0.45)], fill: LINK_COLOR },
		{ k: 'rect', x: mid.x - half, y: mid.y - 11, w: half * 2, h: 22, r: 11, fill: '#ffffff', stroke: LINK_COLOR, sw: 1.5 },
		{ k: 'text', text: flowLinkLabel(el), x: mid.x, y: mid.y + 0.5, size: FLOW_LINK_LABEL_SIZE, weight: 600, fill: INK, align: 'center' }
	];
}

// ---------------------------------------------------------------------------
// The number on a part
// ---------------------------------------------------------------------------

/** What each part shows, by id: what it makes, holds, or has collected. */
export function flowFigures(map: FlowMap, state: FlowState): Map<string, string> {
	const figures = new Map<string, string>();
	for (const part of map.parts.values()) {
		if (part.role === 'source') figures.set(part.id, `+${part.rate}`);
		else if (part.role === 'step') {
			const ins = map.ins.get(part.id) ?? [];
			const needed = ins.reduce((sum, link) => sum + link.amount, 0);
			const held = ins.reduce((sum, link) => sum + Math.min(link.amount, state.held.get(link.id) ?? 0), 0);
			figures.set(part.id, needed ? `${held} / ${needed}` : '');
		} else {
			const have = state.have.get(part.id) ?? (part.role === 'store' ? part.start : 0);
			figures.set(part.id, part.limit === Infinity || part.role !== 'store' ? String(have) : `${have} / ${part.limit}`);
		}
	}
	return figures;
}

const resting = new WeakMap<readonly BoardElement[], Map<string, string>>();

/** The numbers before anybody presses play. */
export function restingFigures(elements: readonly BoardElement[]): Map<string, string> {
	const known = resting.get(elements);
	if (known) return known;
	const map = readFlowMap(elements);
	const figures = flowFigures(map, startFlow(map));
	resting.set(elements, figures);
	return figures;
}

/** Part of what says that a layer has to be drawn again. */
export function flowDrawKey(el: BoardElement, figures: ReadonlyMap<string, string>): string {
	if (isFlowNode(el)) return `:${figures.get(el.id) ?? ''}`;
	const c = flowCurveOf(el);
	return c ? `:${c.x1},${c.y1},${c.cx},${c.cy},${c.x2},${c.y2}` : '';
}

// ---------------------------------------------------------------------------
// Canvas
// ---------------------------------------------------------------------------

const iconPaths = new Map<string, Path2D>();

function paint(ctx: CanvasRenderingContext2D, shapes: FlowShape[]): void {
	for (const s of shapes) {
		switch (s.k) {
			case 'rect':
				ctx.beginPath();
				ctx.roundRect(s.x, s.y, s.w, s.h, s.r);
				if (s.fill) { ctx.fillStyle = s.fill; ctx.fill(); }
				if (s.stroke) { ctx.strokeStyle = s.stroke; ctx.lineWidth = s.sw ?? 1; ctx.stroke(); }
				break;
			case 'icon': {
				let path = iconPaths.get(s.d);
				if (!path) iconPaths.set(s.d, (path = new Path2D(s.d)));
				ctx.save();
				ctx.translate(s.x, s.y);
				ctx.scale(s.size / 24, s.size / 24);
				ctx.strokeStyle = s.stroke;
				ctx.lineWidth = 2;
				ctx.lineCap = 'round';
				ctx.lineJoin = 'round';
				ctx.stroke(path);
				ctx.restore();
				break;
			}
			case 'text':
				ctx.font = fontOf(s.size, s.weight);
				ctx.fillStyle = s.fill;
				ctx.textAlign = s.align;
				ctx.textBaseline = 'middle';
				ctx.fillText(s.text, s.x, s.y);
				break;
			case 'curve':
				ctx.strokeStyle = s.stroke;
				ctx.lineWidth = s.sw;
				ctx.lineCap = 'round';
				ctx.beginPath();
				ctx.moveTo(s.c.x1, s.c.y1);
				ctx.quadraticCurveTo(s.c.cx, s.c.cy, s.c.x2, s.c.y2);
				ctx.stroke();
				break;
			case 'poly':
				ctx.fillStyle = s.fill;
				ctx.beginPath();
				s.points.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
				ctx.closePath();
				ctx.fill();
				break;
		}
	}
}

/** Draws one part or one laid out link where it stands on the board. */
export function drawFlowElement(ctx: CanvasRenderingContext2D, el: BoardElement, figures: ReadonlyMap<string, string>): void {
	const measure: Measure = (text, size, weight) => {
		ctx.font = fontOf(size, weight);
		return ctx.measureText(text).width;
	};
	if (isFlowNode(el)) paint(ctx, nodeShapes(el, figures.get(el.id) ?? '', measure));
	else if (isFlowLink(el)) paint(ctx, linkShapes(el));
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

/** Never more than this many dots on one link: the numbers say how much it was. */
const MAX_DOTS = 5;

/** `along` runs from 0 to 1 while a round is on its way. */
export function drawFlowDots(ctx: CanvasRenderingContext2D, links: readonly BoardElement[], moved: ReadonlyMap<string, number>, colors: ReadonlyMap<string, string>, along: number): void {
	for (const el of links) {
		if (!isFlowLink(el)) continue;
		const c = flowCurveOf(el);
		const n = Math.min(MAX_DOTS, moved.get(el.id) ?? 0);
		if (!c || !n) continue;
		for (let i = 0; i < n; i++) {
			// One after the other, and all of them there at the end.
			const lag = n > 1 ? (i / (n - 1)) * 0.4 : 0;
			const t = Math.min(1, Math.max(0, (along - lag) / (1 - (n > 1 ? 0.4 : 0))));
			if (t <= 0 || t >= 1) continue;
			const p = flowCurvePoint(c, t * t * (3 - 2 * t));
			ctx.beginPath();
			ctx.arc(p.x, p.y, 6, 0, Math.PI * 2);
			ctx.fillStyle = colors.get(el.fromId) ?? LINK_COLOR;
			ctx.fill();
			ctx.strokeStyle = '#ffffff';
			ctx.lineWidth = 2;
			ctx.stroke();
		}
	}
}

export interface FlowHint { text: string; tone: 'warn' | 'alert' }

/** Tags on the lower edge of a part. They stay readable when the board is zoomed out. */
export function drawFlowHints(ctx: CanvasRenderingContext2D, el: FlowNodeElement, hints: readonly FlowHint[], zoom: number): void {
	const size = Math.max(12, 10 / zoom);
	const h = size * 1.6;
	let y = el.y + el.height - h / 2;
	for (const hint of hints) {
		ctx.font = fontOf(size, 700);
		const w = ctx.measureText(hint.text).width + size * 1.4;
		const cx = el.x + el.width / 2;
		paint(ctx, [
			{ k: 'rect', x: cx - w / 2, y, w, h, r: h / 2, fill: hint.tone === 'alert' ? '#b91c1c' : '#fde68a', stroke: '#ffffff', sw: size / 8 },
			{ k: 'text', text: hint.text, x: cx, y: y + h / 2, size, weight: 700, fill: hint.tone === 'alert' ? '#ffffff' : '#78350f', align: 'center' }
		]);
		y += h;
	}
}

/** Where a new link is pulled out of a part. */
export const flowHandleOf = (el: FlowNodeElement): { x: number; y: number } => ({ x: el.x + el.width, y: el.y + el.height / 2 });
/** How far around it a press still counts. On a small drawing the part itself stays free to be moved. */
export const flowHandleReach = (el: FlowNodeElement, zoom: number): number => Math.min(18 / zoom, el.width / 4);
export const canGive = (el: FlowNodeElement): boolean => el.role !== 'exit' && el.role !== 'goal';

export function drawFlowHandle(ctx: CanvasRenderingContext2D, el: FlowNodeElement, zoom: number): void {
	const { x, y } = flowHandleOf(el);
	const r = Math.min(9 / zoom, el.height / 5);
	paint(ctx, [
		{ k: 'rect', x: x - r, y: y - r, w: r * 2, h: r * 2, r, fill: SELECT, stroke: '#ffffff', sw: r / 4.5 },
		{ k: 'icon', d: 'M6 12h12M13 7l5 5-5 5', x: x - r * 0.75, y: y - r * 0.75, size: r * 1.5, stroke: '#ffffff' }
	]);
}

// ---------------------------------------------------------------------------
// SVG
// ---------------------------------------------------------------------------

const num = (n: number) => String(Math.round(n * 100) / 100 || 0);
const xml = (text: string) => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** The same drawing as SVG, moved by (-vx, -vy). */
export function flowElementToSvg(el: BoardElement, figures: ReadonlyMap<string, string>, vx: number, vy: number): string {
	const shapes = isFlowNode(el) ? nodeShapes(el, figures.get(el.id) ?? '', guess) : isFlowLink(el) ? linkShapes(el) : [];
	const X = (n: number) => num(n - vx);
	const Y = (n: number) => num(n - vy);
	return shapes.map((s) => {
		switch (s.k) {
			case 'rect': return `<rect x="${X(s.x)}" y="${Y(s.y)}" width="${num(s.w)}" height="${num(s.h)}" rx="${num(s.r)}" fill="${s.fill ?? 'none'}"${s.stroke ? ` stroke="${s.stroke}" stroke-width="${num(s.sw ?? 1)}"` : ''}/>`;
			case 'icon': return `<path transform="translate(${X(s.x)} ${Y(s.y)}) scale(${num(s.size / 24)})" d="${s.d}" fill="none" stroke="${s.stroke}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>`;
			case 'text': return `<text x="${X(s.x)}" y="${Y(s.y)}" font-family="${FLOW_FONT}" font-size="${s.size}" font-weight="${s.weight}" fill="${s.fill}" dominant-baseline="central"${s.align === 'center' ? ' text-anchor="middle"' : ''}>${xml(s.text)}</text>`;
			case 'curve': return `<path d="M${X(s.c.x1)} ${Y(s.c.y1)}Q${X(s.c.cx)} ${Y(s.c.cy)} ${X(s.c.x2)} ${Y(s.c.y2)}" fill="none" stroke="${s.stroke}" stroke-width="${num(s.sw)}" stroke-linecap="round"/>`;
			case 'poly': return `<polygon points="${s.points.map(([x, y]) => `${X(x)},${Y(y)}`).join(' ')}" fill="${s.fill}"/>`;
		}
	}).join('\n');
}
