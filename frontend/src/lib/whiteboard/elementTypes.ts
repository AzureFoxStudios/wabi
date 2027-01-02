import type { WhiteboardElement } from './boardTypes';

// ---------------------------------------------------------------------------
// Primitives
// ---------------------------------------------------------------------------

export interface Point {
	x: number;
	y: number;
	pressure?: number;
}

// ---------------------------------------------------------------------------
// Element base & concrete shapes
// ---------------------------------------------------------------------------

export interface ElementBase {
	id: string;
	type: string;
	x: number;
	y: number;
	width: number;
	height: number;
	/**
	 * Older apps count up here how far something was turned and draw it upright all the same. Boards are full of values
	 * nobody ever saw, so nothing reads this. `angle` is what turns.
	 */
	rotation: number;
	/** How far it is turned around its middle, in radians, clockwise. A line, an arrow and a stroke turn with their points instead. */
	angle?: number;
	zIndex: number;
	layerId: string;
	opacity: number;
	strokeColor: string;
	strokeWidth: number;
	fillColor: string;
	createdBy: string;
	updatedAt: number;
	locked: boolean;
	hardness?: number;
	brushPreset?: string;
	strokeDash?: number[];
}

export interface StrokeElement extends ElementBase {
	type: 'stroke';
	points: Point[];
}

export interface LineElement extends ElementBase {
	type: 'line';
}

export interface RectElement extends ElementBase {
	type: 'rect';
	borderRadius: number;
}

export interface EllipseElement extends ElementBase {
	type: 'ellipse';
}

export interface ArrowElement extends ElementBase {
	type: 'arrow';
	arrowHead: 'end' | 'both' | 'none';
}

export interface TextElement extends ElementBase {
	type: 'text';
	text: string;
	fontSize: number;
	fontFamily: string;
	/** Board-scoped custom font (fontAssets); when set it wins over fontFamily. */
	fontId?: string;
	textAlign: 'left' | 'center' | 'right';
}

export interface CodeElement extends ElementBase {
	type: 'code';
	code: string;
	language: string;
	fontSize: number;
}

export interface ImageElement extends ElementBase {
	type: 'image';
	src: string;
	assetId?: string;
	fileName?: string;
	mimeType?: string;
	naturalWidth: number;
	naturalHeight: number;
}

export interface MathElement extends ElementBase {
	type: 'math';
	latex: string;
	fontSize: number;
}

export type FlowRole = 'source' | 'store' | 'step' | 'exit' | 'goal';

/** One part of a flow map. What a run does to it is never written here. */
export interface FlowNodeElement extends ElementBase {
	type: 'flow-node';
	role: FlowRole;
	label: string;
	/** Store: how many it holds before the first round. */
	start?: number;
	/** Store: the most it can hold. Missing means no limit. */
	limit?: number;
	/** Source: how many it makes each round. */
	rate?: number;
}

/**
 * Joins two parts. Where it is drawn always comes from the two parts
 * (`placeFlowLinks`), so moving a part never needs a second change.
 */
export interface FlowLinkElement extends ElementBase {
	type: 'flow-link';
	fromId: string;
	toId: string;
	/** The most that travels along it in one round. */
	amount: number;
	resource?: string;
}

export type BoardElement =
	| StrokeElement
	| LineElement
	| RectElement
	| EllipseElement
	| ArrowElement
	| TextElement
	| CodeElement
	| ImageElement
	| MathElement
	| FlowNodeElement
	| FlowLinkElement;

export type BoardElementType = BoardElement['type'];

// ---------------------------------------------------------------------------
// Default style applied to new elements
// ---------------------------------------------------------------------------

export const DEFAULT_STYLE = {
	strokeColor: '#111111',
	strokeWidth: 4,
	fillColor: 'transparent',
	opacity: 1,
	hardness: 1,
	fontSize: 16,
	fontFamily: 'sans-serif',
	fontId: undefined,
	strokeDash: undefined,
	borderRadius: 0
} as const;

// ---------------------------------------------------------------------------
// ID generation (no deps)
// ---------------------------------------------------------------------------

export function generateElementId(): string {
	const ts = Date.now().toString(36);
	const rand = Math.random().toString(36).slice(2, 8);
	return `${ts}-${rand}`;
}

// ---------------------------------------------------------------------------
// Transport serialization
// ---------------------------------------------------------------------------

export function toTransportElement(el: BoardElement): WhiteboardElement {
	return { ...el } as unknown as WhiteboardElement;
}

export function fromTransportElement(raw: WhiteboardElement): BoardElement {
	return { ...raw } as unknown as BoardElement;
}
