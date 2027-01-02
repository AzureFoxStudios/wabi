import { get } from 'svelte/store';
import { boardStore, type BoardDocument } from './boardStore';
import type { WhiteboardLayer } from './boardTypes';
import type { BoardElement, StrokeElement } from './elementTypes';
import { makeBackup, type Progress } from './boardBackup';
import { boardFile } from './boardFiles';
import { chosen } from './boardClipboard';
import { angleOf, middleOf } from './coords';
import { areaOf, dropDrawings, pictureState, preloadImage, renderLayersWithBlend } from './boardRenderer';
import { flowElementToSvg, flowLook, type FlowLook } from './flowDraw';
import { placeFlowLinks } from './flowMap';
import { fontComing, getActiveFontScope } from './fontAssets';
import { sortWhiteboardLayers } from './layers';
import { mathReady } from './mathRender';
import { hydrateRasterLayer, isPaintHere } from './rasterLayers';
import { CODE_CARD_METRICS, CODE_FONT_STACK, TEXT_LINE_HEIGHT_FACTOR } from './textMetrics';
import { CODE_CARD_BG, CODE_CARD_BORDER, CODE_LANGUAGE_TAG_COLOR, colorsComing, highlightCodeLines, tokenColor } from './codeHighlight';

function sanitizeExportBaseName(boardId: string): string {
	const normalized = (boardId || 'whiteboard')
		.replace(/[^a-z0-9]+/gi, '-')
		.replace(/^-+|-+$/g, '')
		.toLowerCase();
	return normalized || 'whiteboard';
}

function downloadBlob(blob: Blob, fileName: string): void {
	const objectUrl = URL.createObjectURL(blob);
	const anchor = document.createElement('a');
	anchor.href = objectUrl;
	anchor.download = fileName;
	document.body.appendChild(anchor);
	anchor.click();
	anchor.remove();
	setTimeout(() => URL.revokeObjectURL(objectUrl), 0);
}

const hiddenIn = ({ layers }: BoardDocument): Set<string> => new Set(layers.filter(({ visible }) => visible === false).map(({ id }) => id));

/** Whether this board is still the one that is open. Paint and fonts are drawn as the open one has them. */
const isOpen = ({ boardId }: BoardDocument): boolean => get(boardStore).boardId === boardId;

/**
 * Waits until everything that can be seen has loaded: the board itself loads only what is near the screen. The answer is
 * how many pictures and paint layers did not come.
 */
async function allHere(board: BoardDocument, progress?: Progress): Promise<number> {
	const hidden = hiddenIn(board), fonts = getActiveFontScope(), begun = Date.now();
	const seen = board.elements.filter(({ layerId }) => !hidden.has(layerId)), pictures = [...new Set(seen.map((el) => el.type === 'image' ? el.src : ''))].filter(Boolean);
	const paint = board.layers.filter(({ id, mode, assetUrl }) => mode === 'raster' && assetUrl && !hidden.has(id)), failed = new Set<string>();
	// Those of the server a few at a time: it refuses who asks for all at once.
	const own = pictures.filter((src) => boardFile(src) && pictureState(src) !== 'here'), next = new Set(own);
	for (const src of pictures) if (!next.has(src)) preloadImage(src);
	const ask = () => {
		const under = own.filter((src) => !next.has(src) && pictureState(src) === 'coming').length;
		for (const src of [...next].slice(0, Math.max(0, AT_ONCE - under))) {
			next.delete(src);
			preloadImage(src);
		}
	};
	for (const layer of paint) hydrateRasterLayer(board.boardId, layer).catch(() => failed.add(layer.id));
	// While somebody paints on it a layer gets one picture after the other.
	const painted = (layer: WhiteboardLayer) => isPaintHere(board.boardId, boardStore.getLayer(board.boardId, layer.id) ?? layer);
	const loading = () => next.size + pictures.filter((src) => !next.has(src) && pictureState(src) === 'coming').length + paint.filter((layer) => !failed.has(layer.id) && !painted(layer)).length;
	const drawing = () => seen.some((el) => (el.type === 'math' && !mathReady(el.latex, el.fontSize, el.strokeColor)) || (el.type === 'text' && !!el.fontId && fontComing(fonts, el.fontId)) || (el.type === 'code' && colorsComing(el.language)));
	ask();
	for (let left = loading(), last = begun; (left || drawing()) && isOpen(board) && Date.now() - last < (left ? PATIENCE_MS : 30_000); ) {
		if (Date.now() - begun > 1000) progress?.(pictures.length + paint.length - left, pictures.length + paint.length);
		await new Promise((resolve) => setTimeout(resolve, 50));
		ask();
		const now = loading();
		if (now < left) last = Date.now();
		left = now;
	}
	return pictures.filter((src) => pictureState(src) !== 'here').length + paint.filter((layer) => !painted(layer)).length;
}

/** All there is to see, with the width of the lines, the heads of the arrows and what is painted. Of an empty board one screen. */
function exportArea({ elements, layers, viewport: { x, y, zoom } }: BoardDocument): { x: number; y: number; width: number; height: number } {
	return areaOf(elements, layers) ?? { x, y, width: 1280 / zoom, height: 720 / zoom };
}

function canvasToBlob(canvas: HTMLCanvasElement, type: string): Promise<Blob> {
	return new Promise((resolve, reject) => {
		canvas.toBlob((blob) => {
			if (blob) resolve(blob);
			else reject(new Error('Failed to serialize whiteboard export.'));
		}, type);
	});
}

/** So much room around it, in pixels of the board. */
const PADDING = 32;
/** So long it waits for the next picture that is on its way. On a bad line a photo takes minutes. */
const PATIENCE_MS = 180_000;
const AT_ONCE = 4;
/** A phone makes no larger picture than this: pixels in all, and on one side. */
const MOST_PIXELS = 16_000_000, LONGEST = 16_000;
/** So much is drawn at once. Each layer has a canvas of its own, and those would take many times the picture. */
const TILE = 1024;

/** Twice as sharp as on the board where there is room, and less when the drawing is large: nothing is cut off. */
export function pictureSize(width: number, height: number): { scale: number; width: number; height: number } {
	const w = width + 2 * PADDING, h = height + 2 * PADDING;
	const scale = Math.min(2, LONGEST / Math.max(w, h), Math.sqrt(MOST_PIXELS / (w * h)));
	return { scale, width: Math.max(1, Math.floor(w * scale)), height: Math.max(1, Math.floor(h * scale)) };
}

/** On `paper`, the colour under the drawing on this person's screen. The guides on it are only for drawing. The answer: how many pictures and paint layers are missing in it. Null: another board was opened before everything was there, and there is no picture. */
export async function exportBoardAsPng(board: BoardDocument, paper: string, progress?: Progress): Promise<number | null> {
	const missing = await allHere(board, progress);
	if (!isOpen(board)) return null;
	const area = exportArea(board), { scale, width, height } = pictureSize(area.width, area.height);
	const canvas = Object.assign(document.createElement('canvas'), { width, height }), ctx = canvas.getContext('2d');
	if (!ctx) throw new Error('No canvas for the picture');
	ctx.fillStyle = paper;
	ctx.fillRect(0, 0, width, height);
	const flow = flowLook(board.elements, paper);
	// On whole pixels, so that the parts fit together.
	const left = Math.round((area.x - PADDING) * scale), top = Math.round((area.y - PADDING) * scale);
	for (let y = 0; y < height; y += TILE) for (let x = 0; x < width; x += TILE) {
		const wide = Math.min(TILE, width - x), high = Math.min(TILE, height - y);
		ctx.save();
		ctx.translate(x, y);
		ctx.beginPath();
		ctx.rect(0, 0, wide, high);
		ctx.clip();
		renderLayersWithBlend(ctx, board.elements, { x: (left + x) / scale, y: (top + y) / scale, zoom: scale }, board.layers, wide, high, 1, flow);
		ctx.restore();
	}
	dropDrawings();
	downloadBlob(await canvasToBlob(canvas, 'image/png'), `${sanitizeExportBaseName(board.boardId)}.png`);
	return missing;
}

/** Only what is selected, whatever lies around it. Null: nothing of that is to be seen. */
export function onlySelected(board: BoardDocument, selection: Set<string>): BoardDocument | null {
	const layers = board.layers.map((layer) => ({ ...layer, mode: 'vector' as const })), hidden = hiddenIn(board);
	const elements = chosen({ ...board, layers, selection });
	return elements.some(({ layerId }) => !hidden.has(layerId)) ? { ...board, layers, elements } : null;
}

/** How many pictures are missing in it, and whether that is because it would be too large. `progress`: so many of so many are in it. */
export async function exportBoardAsBackup(board: BoardDocument, progress?: Progress): Promise<{ missing: number; large: boolean }> {
	const { text, missing, large } = await makeBackup(board, progress), day = new Date().toLocaleDateString('sv');
	downloadBlob(new Blob([text], { type: 'application/json' }), `${sanitizeExportBaseName(board.boardId)}-${day}.json`);
	return { missing, large };
}

// ---------------------------------------------------------------------------
// SVG export (dependency-free, deterministic)
// ---------------------------------------------------------------------------

function fmtNum(n: number): string {
	const rounded = Math.round(n * 1000) / 1000;
	return Object.is(rounded, -0) ? '0' : String(rounded);
}

function escapeXml(value: string): string {
	return value
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;')
		.replace(/'/g, '&apos;');
}

interface SvgContext {
	vx: number;
	vy: number;
	flow: FlowLook;
}

function elementToSvg(el: BoardElement, ctx: SvgContext): string {
	const elType = el.type;
	const dx = (v: number) => v - ctx.vx;
	const dy = (v: number) => v - ctx.vy;
	const attrs: string[] = [];
	if (el.opacity !== undefined && el.opacity < 0.999) {
		attrs.push(`opacity="${fmtNum(el.opacity)}"`);
	}
	const angle = angleOf(el), middle = middleOf(el);
	if (angle) attrs.push(`transform="rotate(${fmtNum((angle * 180) / Math.PI)} ${fmtNum(dx(middle.x))} ${fmtNum(dy(middle.y))})"`);
	const gOpen = attrs.length > 0 ? `<g ${attrs.join(' ')}>` : '';
	const gClose = attrs.length > 0 ? '</g>' : '';

	let body = '';
	switch (el.type) {
		case 'stroke': {
			const s = el as StrokeElement;
			if (s.points.length === 1) {
				const p = s.points[0];
				const r = Math.max(0.5, (s.strokeWidth || 1) / 2);
				body = `<circle cx="${fmtNum(dx(p.x))}" cy="${fmtNum(dy(p.y))}" r="${fmtNum(r)}" fill="${escapeXml(s.strokeColor)}"/>`;
			} else {
				const points = s.points.map((p) => `${fmtNum(dx(p.x))},${fmtNum(dy(p.y))}`).join(' ');
				body = `<polyline points="${points}" fill="none" stroke="${escapeXml(s.strokeColor)}" stroke-width="${fmtNum(s.strokeWidth || 1)}" stroke-linecap="round" stroke-linejoin="round"/>`;
			}
			break;
		}
		case 'line': {
			body = `<line x1="${fmtNum(dx(el.x))}" y1="${fmtNum(dy(el.y))}" x2="${fmtNum(dx(el.x + el.width))}" y2="${fmtNum(dy(el.y + el.height))}" stroke="${escapeXml(el.strokeColor)}" stroke-width="${fmtNum(el.strokeWidth)}" stroke-linecap="round"/>`;
			break;
		}
		case 'rect': {
			const fill = el.fillColor && el.fillColor !== 'transparent' ? el.fillColor : 'none';
			const rx = (el as BoardElement & { borderRadius?: number }).borderRadius || 0;
			body = `<rect x="${fmtNum(dx(el.x))}" y="${fmtNum(dy(el.y))}" width="${fmtNum(el.width)}" height="${fmtNum(el.height)}" rx="${fmtNum(rx)}" fill="${escapeXml(fill)}"${el.strokeWidth > 0 ? ` stroke="${escapeXml(el.strokeColor)}" stroke-width="${fmtNum(el.strokeWidth)}"` : ''}/>`;
			break;
		}
		case 'ellipse': {
			const fill = el.fillColor && el.fillColor !== 'transparent' ? el.fillColor : 'none';
			body = `<ellipse cx="${fmtNum(dx(el.x + el.width / 2))}" cy="${fmtNum(dy(el.y + el.height / 2))}" rx="${fmtNum(Math.abs(el.width) / 2)}" ry="${fmtNum(Math.abs(el.height) / 2)}" fill="${escapeXml(fill)}"${el.strokeWidth > 0 ? ` stroke="${escapeXml(el.strokeColor)}" stroke-width="${fmtNum(el.strokeWidth)}"` : ''}/>`;
			break;
		}
		case 'arrow': {
			const x1 = el.x, y1 = el.y;
			const x2 = el.x + el.width, y2 = el.y + el.height;
			const headLen = Math.max(10, el.strokeWidth * 4);
			const angle = Math.atan2(y2 - y1, x2 - x1);
			const parts: string[] = [];
			parts.push(`<line x1="${fmtNum(dx(x1))}" y1="${fmtNum(dy(y1))}" x2="${fmtNum(dx(x2))}" y2="${fmtNum(dy(y2))}" stroke="${escapeXml(el.strokeColor)}" stroke-width="${fmtNum(el.strokeWidth)}" stroke-linecap="round"/>`);
			const arrowHead = (el as BoardElement & { arrowHead?: string }).arrowHead || 'end';
			const headAt = (cx: number, cy: number, a: number) => {
				const tip = [cx, cy];
				const b1 = [cx - headLen * Math.cos(a - Math.PI / 6), cy - headLen * Math.sin(a - Math.PI / 6)];
				const b2 = [cx - headLen * Math.cos(a + Math.PI / 6), cy - headLen * Math.sin(a + Math.PI / 6)];
				return `${fmtNum(dx(tip[0]))},${fmtNum(dy(tip[1]))} ${fmtNum(dx(b1[0]))},${fmtNum(dy(b1[1]))} ${fmtNum(dx(b2[0]))},${fmtNum(dy(b2[1]))}`;
			};
			if (arrowHead === 'end' || arrowHead === 'both') {
				parts.push(`<polygon points="${headAt(x2, y2, angle)}" fill="${escapeXml(el.strokeColor)}"/>`);
			}
			if (arrowHead === 'both') {
				parts.push(`<polygon points="${headAt(x1, y1, angle + Math.PI)}" fill="${escapeXml(el.strokeColor)}"/>`);
			}
			body = parts.join('\n');
			break;
		}
		case 'text': {
			const te = el as BoardElement & { text?: string; fontSize?: number; fontFamily?: string; textAlign?: string };
			const fontSize = te.fontSize || 16;
			const fontFamily = te.fontFamily || 'sans-serif';
			const textAlign = te.textAlign || 'left';
			const anchor = textAlign === 'center' ? 'middle' : textAlign === 'right' ? 'end' : 'start';
			const tx = textAlign === 'center' ? el.x + el.width / 2 : textAlign === 'right' ? el.x + el.width : el.x;
			const lines = (te.text || '').split('\n');
			const lineHeight = fontSize * 1.3;
			const tspans = lines
				.map((line, i) => `<tspan x="${fmtNum(dx(tx))}" dy="${i === 0 ? 0 : lineHeight}">${escapeXml(line)}</tspan>`)
				.join('');
			body = `<text x="${fmtNum(dx(tx))}" y="${fmtNum(dy(el.y))}" font-family="${escapeXml(fontFamily)}" font-size="${fontSize}" fill="${escapeXml(el.strokeColor)}" text-anchor="${anchor}">${tspans}</text>`;
			break;
		}
		case 'code': {
			const ce = el as BoardElement & { code?: string; language?: string; fontSize?: number };
			const fontSize = ce.fontSize || 13;
			const pad = CODE_CARD_METRICS.padding;
			const parts: string[] = [];
			parts.push(`<rect x="${fmtNum(dx(el.x))}" y="${fmtNum(dy(el.y))}" width="${fmtNum(el.width)}" height="${fmtNum(el.height)}" rx="${CODE_CARD_METRICS.borderRadius}" fill="${CODE_CARD_BG}"${el.strokeWidth > 0 ? ` stroke="${CODE_CARD_BORDER}" stroke-width="${fmtNum(el.strokeWidth)}"` : ''}/>`);
			if (ce.language) {
				const tagSize = Math.max(9, Math.round(fontSize * 0.62));
				parts.push(`<text x="${fmtNum(dx(el.x + el.width - pad))}" y="${fmtNum(dy(el.y + Math.round(pad * 0.35)))}" font-family="${escapeXml(CODE_FONT_STACK)}" font-size="${tagSize}" fill="${CODE_LANGUAGE_TAG_COLOR}" text-anchor="end">${escapeXml(ce.language)}</text>`);
			}
			const lines = highlightCodeLines(String(ce.code || ''), String(ce.language || ''));
			const lineHeight = fontSize * TEXT_LINE_HEIGHT_FACTOR;
			const tspans = lines
				.map((line, i) => {
					const runs = line
						.map((run) => `<tspan fill="${tokenColor(run.type)}">${escapeXml(run.text)}</tspan>`)
						.join('');
					return `<text x="${fmtNum(dx(el.x + pad))}" y="${fmtNum(dy(el.y + pad + i * lineHeight))}" font-family="${escapeXml(CODE_FONT_STACK)}" font-size="${fontSize}">${runs}</text>`;
				})
				.join('\n');
			parts.push(tspans);
			body = parts.join('\n');
			break;
		}
		case 'image': {
			const ie = el as BoardElement & { src?: string };
			body = `<!-- image may require auth; href is best-effort -->\n<image href="${escapeXml(ie.src || '')}" x="${fmtNum(dx(el.x))}" y="${fmtNum(dy(el.y))}" width="${fmtNum(el.width)}" height="${fmtNum(el.height)}"/>`;
			break;
		}
		case 'math': {
			const me = el as BoardElement & { latex?: string; fontSize?: number; strokeColor?: string };
			const latex = (me.latex || '').replace(/--/g, '- -');
			const fontSize = fmtNum((me.fontSize || 16) * 0.8);
			const color = me.strokeColor || '#94a3b8';
			body = `<text x="${fmtNum(dx(el.x))}" y="${fmtNum(dy(el.y + (me.fontSize || 16) * 0.8))}" font-size="${fontSize}" fill="${escapeXml(color)}" font-family="serif">${escapeXml(latex)}</text>`;
			break;
		}
		case 'flow-node':
		case 'flow-link':
			body = flowElementToSvg(el, ctx.flow, ctx.vx, ctx.vy);
			break;
		default:
			body = `<!-- unsupported element type: ${elType} -->`;
			break;
	}

	return `${gOpen}${body}${gClose}`;
}

function sortElementsForExport(boardDocument: BoardDocument): BoardElement[] {
	const layerOrder = new Map<string, number>();
	const layerOpacity = new Map<string, number>();
	const visibleLayerIds = new Set<string>();
	for (const layer of sortWhiteboardLayers(boardDocument.layers || [])) {
		layerOrder.set(layer.id, layer.order);
		layerOpacity.set(layer.id, layer.opacity);
		if (layer.visible !== false) visibleLayerIds.add(layer.id);
	}
	return [...placeFlowLinks(boardDocument.elements)]
		.filter((el) => {
			if (!el.layerId) return true;
			if (!layerOrder.has(el.layerId)) return true; // orphaned → drawn bottom
			return visibleLayerIds.has(el.layerId);
		})
		.sort((a, b) => {
			const aLayer = layerOrder.get(a.layerId || '') ?? 0;
			const bLayer = layerOrder.get(b.layerId || '') ?? 0;
			if (aLayer !== bLayer) return aLayer - bLayer;
			return a.zIndex - b.zIndex;
		});
}

export function exportBoardAsSvg(boardDocument: BoardDocument): void {
	const area = exportArea(boardDocument), vx = area.x - PADDING, vy = area.y - PADDING;
	const width = Math.ceil(area.width + PADDING * 2), height = Math.ceil(area.height + PADDING * 2);

	const paper = boardDocument.canvasBgColor || '#f8fafc';
	const ctx: SvgContext = { vx, vy, flow: flowLook(boardDocument.elements, paper) };

	const groups: string[] = [];
	const layerOrder = new Map<string, number>();
	const layerOpacity = new Map<string, number>();
	const layers = sortWhiteboardLayers(boardDocument.layers || []);
	for (const layer of layers) {
		layerOrder.set(layer.id, layer.order);
		layerOpacity.set(layer.id, layer.opacity);
	}
	const sorted = sortElementsForExport(boardDocument);

	let currentLayerOrder: number | null = null;
	const closeGroup = () => {
		if (currentLayerOrder !== null) groups.push('</g>');
		currentLayerOrder = null;
	};

	for (const el of sorted) {
		const order = layerOrder.get(el.layerId || '');
		const resolvedOrder = order ?? -1;
		const opacity = order !== undefined ? layerOpacity.get(el.layerId || '') ?? 1 : 1;
		if (resolvedOrder !== currentLayerOrder) {
			closeGroup();
			currentLayerOrder = resolvedOrder;
			if (resolvedOrder !== -1) {
				groups.push(opacity < 0.999 ? `<g opacity="${fmtNum(opacity)}">` : '<g>');
			}
		}
		groups.push(elementToSvg(el, ctx));
	}
	closeGroup();

	const body = groups.join('\n');
	const svg =
		`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">\n` +
		`<rect width="${width}" height="${height}" fill="${escapeXml(paper)}"/>\n` +
		body +
		'\n</svg>';

	const blob = new Blob([svg], { type: 'image/svg+xml' });
	downloadBlob(blob, `${sanitizeExportBaseName(boardDocument.boardId)}.svg`);
}
