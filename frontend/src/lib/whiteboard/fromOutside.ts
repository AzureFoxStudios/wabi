import type { BoardElement, FlowRole } from './elementTypes';

// Things for a board that do not come from the server: out of the clipboard, or out of a file. Anybody can have written
// them, so only what a board knows is taken, and only if it is what it should be.

type Kind = 'number' | 'string';
const EVERY: Record<string, Kind> = {
	id: 'string', layerId: 'string', x: 'number', y: 'number', width: 'number', height: 'number', angle: 'number', zIndex: 'number',
	opacity: 'number', strokeColor: 'string', strokeWidth: 'number', fillColor: 'string', hardness: 'number', brushPreset: 'string'
};
const OWN: Record<BoardElement['type'], Record<string, Kind>> = {
	stroke: {}, line: {}, ellipse: {},
	rect: { borderRadius: 'number' },
	arrow: { arrowHead: 'string' },
	text: { text: 'string', fontSize: 'number', fontFamily: 'string', fontId: 'string', textAlign: 'string' },
	code: { code: 'string', language: 'string', fontSize: 'number' },
	image: { src: 'string', assetId: 'string', fileName: 'string', mimeType: 'string', naturalWidth: 'number', naturalHeight: 'number' },
	math: { latex: 'string', fontSize: 'number' },
	'flow-node': { role: 'string', label: 'string', start: 'number', limit: 'number', rate: 'number' },
	'flow-link': { fromId: 'string', toId: 'string', amount: 'number', resource: 'string' }
};
/** Without these it is nothing. */
const NEEDS: Partial<Record<BoardElement['type'], string[]>> = {
	text: ['text', 'fontSize'], code: ['code', 'fontSize'], image: ['src'], math: ['latex', 'fontSize'], 'flow-node': ['role', 'label'], 'flow-link': ['fromId', 'toId', 'amount']
};
const ROLES: FlowRole[] = ['source', 'store', 'step', 'exit', 'goal'];
/** Further out nobody ever finds it, and longer text is no label. */
const FARTHEST = 1e7, LONGEST = 200_000, MOST_POINTS = 50_000;
/** A picture can be in its address. No board holds a longer one. */
const LONGEST_PICTURE = 3_000_000;

const isNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= FARTHEST;
const fits = (value: unknown, kind: Kind): boolean => kind === 'number' ? isNumber(value) : typeof value === 'string' && value.length <= (value.startsWith('data:image/') ? LONGEST_PICTURE : LONGEST);

function readPoints(value: unknown): { x: number; y: number; pressure?: number }[] | null {
	if (!Array.isArray(value) || !value.length || value.length > MOST_POINTS) return null;
	if (!value.every((point) => isNumber(point?.x) && isNumber(point?.y))) return null;
	return value.map(({ x, y, pressure }) => isNumber(pressure) ? { x, y, pressure: Math.max(0, Math.min(1, pressure)) } : { x, y });
}

/** One thing of a board, or null if this is none. */
export function readElement(value: unknown): BoardElement | null {
	if (!value || typeof value !== 'object') return null;
	const from = value as Record<string, unknown>, type = from.type as BoardElement['type'];
	if (typeof type !== 'string' || !Object.hasOwn(OWN, type)) return null;
	const fields = { ...EVERY, ...OWN[type] };
	const taken = Object.fromEntries(Object.entries(fields).filter(([name, kind]) => fits(from[name], kind)).map(([name]) => [name, from[name]]));
	if (![...(NEEDS[type] ?? []), 'id', 'x', 'y'].every((name) => name in taken)) return null;
	if (type === 'flow-node' && !ROLES.includes(taken.role as FlowRole)) return null;
	const points = type === 'stroke' ? readPoints(from.points) : null;
	if (type === 'stroke' && !points) return null;
	const dash = Array.isArray(from.strokeDash) && from.strokeDash.length <= 8 && from.strokeDash.every((part) => isNumber(part) && part >= 0);
	return {
		width: 0, height: 0, zIndex: 0, layerId: '', opacity: 1, strokeColor: '#111111', strokeWidth: 1, fillColor: 'transparent',
		...taken, type, rotation: 0, createdBy: '', updatedAt: Date.now(), locked: false,
		...(points && { points }), ...(dash && { strokeDash: from.strokeDash })
	} as unknown as BoardElement;
}

export const readElements = (value: unknown, most: number): BoardElement[] =>
	Array.isArray(value) ? value.slice(0, most).map(readElement).filter((one): one is BoardElement => one !== null) : [];
