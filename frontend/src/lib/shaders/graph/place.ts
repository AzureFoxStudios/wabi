/** Where everything of a graph lies: as Godot has it, with boxes of a height that is known without measuring. */
import type { Knob } from '../plan';
import type { Frame, GraphNode, GraphPart, Kind, Wire } from './graph';

export const HEAD = 30, ROW = 22, EDGE = 6;
/** What can be turned in a box takes this much, for each row of it. A finger needs more. */
export const TURN = 36, FINGER = 46;
/** Lines that somebody wrote. What is more than this is in the text of the shader. */
export const LINE = 16, MOST_LINES = 12;
export const STRIP = 30;

export interface Placed {
	node: GraphNode;
	knob?: Knob;
	x: number; y: number; width: number; height: number;
	/** Where the rows with the ports begin, from the top of the box. */
	rows: number;
	lines: string[];
}

const strip = (knob: Knob | undefined) => knob?.kind === 'picture' && knob.drawn?.data instanceof Uint8ClampedArray;
const turns = (knob: Knob | undefined, each: number): number => (!knob ? 0 : (knob.kind === 'number' ? knob.parts : 1) * each + (strip(knob) ? STRIP : 0));
const wordy = (words: string | undefined): string[] => { const all = (words ?? '').replace(/\t/g, '  ').split('\n'); while (all.length && !all.at(-1)!.trim()) all.pop(); return all.length > MOST_LINES ? [...all.slice(0, MOST_LINES - 1), '…'] : all; };
/** About how wide a word is: near enough for a box. */
const wide = (words: string, each = 7): number => words.length * each;

export function placeBoxes(part: GraphPart, knobs: ReadonlyMap<string, Knob>, turn = TURN): Placed[] {
	return part.nodes.map((node) => {
		const knob = node.knob ? knobs.get(node.knob) : undefined, lines = wordy(node.words);
		// A crossing of wires is no more than a point.
		if (!node.title && !node.words) return { node, x: node.at[0], y: node.at[1], width: 24, height: ROW, rows: 0, lines };
		const rows = HEAD + (node.holds || node.color ? ROW : 0) + turns(knob, turn) + (lines.length ? lines.length * LINE + 8 : 0) + EDGE;
		const ports = Array.from({ length: Math.max(node.ins.length, node.outs.length) }, (_, n) => wide(`${node.ins[n]?.name ?? ''} ${node.ins[n]?.stands ?? ''}`, 6) + wide(node.outs[n]?.name ?? '', 6) + 44);
		const width = Math.round(Math.min(300, Math.max(knob ? 210 : 96, wide(node.title) + 28, wide(node.holds ?? '') + 40, ...ports, ...lines.map((one) => wide(one, 6.7) + 24))));
		return { node, knob, x: node.at[0], y: node.at[1], width, height: rows + ports.length * ROW + EDGE, rows, lines };
	});
}

export interface Line { wire: Wire; kind: Kind | null; path: string; left: number; right: number; top: number; bottom: number }
export function layWires(part: GraphPart, boxes: readonly Placed[]): Line[] {
	const of = new Map(boxes.map((one) => [one.node.id, one]));
	return part.wires.flatMap((wire) => {
		const from = of.get(wire.from), to = of.get(wire.to);
		if (!from || !to) return [];
		const x = from.x + from.width, y = from.y + from.rows + (wire.out + 0.5) * ROW, endX = to.x, endY = to.y + to.rows + (wire.into + 0.5) * ROW;
		const bend = Math.max(28, Math.abs(endX - x) / 2);
		return [{ wire, kind: from.node.outs[wire.out]?.kind ?? null, path: `M${x} ${y}C${x + bend} ${y} ${endX - bend} ${endY} ${endX} ${endY}`, left: Math.min(x, endX) - bend, right: Math.max(x, endX) + bend, top: Math.min(y, endY), bottom: Math.max(y, endY) }];
	});
}

export interface Area { left: number; top: number; right: number; bottom: number }
export function around(boxes: readonly Placed[], frames: readonly Frame[]): Area {
	const all = [...boxes.map(({ x, y, width, height }) => [x, y, width, height]), ...frames.map(({ at, size }) => [...at, ...size])];
	if (!all.length) return { left: 0, top: 0, right: 1, bottom: 1 };
	return { left: Math.min(...all.map(([x]) => x)), top: Math.min(...all.map(([, y]) => y)), right: Math.max(...all.map(([x, , width]) => x + width)), bottom: Math.max(...all.map(([, y, , height]) => y + height)) };
}

/** The whole graph in the room there is. One that would get too small to read starts at its end instead, where the picture is made. */
export function firstView(area: Area, width: number, height: number): { scale: number; x: number; y: number } {
	const space = 24, across = area.right - area.left, down = area.bottom - area.top, fits = Math.min((width - 2 * space) / across, (height - 2 * space) / down), scale = Math.min(1, Math.max(fits, 0.6));
	const x = across * scale > width - 2 * space ? width - space - area.right * scale : (width - (area.left + area.right) * scale) / 2;
	const y = (height - (area.top + area.bottom) * scale) / 2;
	return { scale, x, y };
}

/** What kind of wire it is, as far as a colour can say. */
export const sortOf = (kind: Kind | null): string => (!kind ? 'plain' : kind === 'bool' ? 'bool' : kind === 'mat4' ? 'matrix' : kind.startsWith('sampler') ? 'picture' : kind.startsWith('vec') ? 'vector' : 'number');
