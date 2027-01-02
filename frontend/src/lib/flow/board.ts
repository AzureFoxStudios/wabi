import type { BoardElement, FlowRole } from '$lib/whiteboard/elementTypes';
import { FLOW_ROLES, flowAmount, flowLimit, flowRate, flowStart, isFlowLink, isFlowNode, readFlowMap } from '$lib/whiteboard/flowMap';
import { emptyDoc, type FlowDoc, type Link, type Part } from './types';

// ---------------------------------------------------------------------------
// A flow map off a whiteboard, as the same thing a text becomes. Only what the
// map itself needs is taken: no ids, no names of who drew it, nothing else that
// stands on the board.
// ---------------------------------------------------------------------------

/** One place on the board, as far apart as the ready-made maps stand. */
const COLUMN = 324;
const ROW = 150;
/** Wider than this and a map in a message is easier to read when it lays itself out. */
const MOST_COLUMNS = 5;
/** Further down than a text can say. */
const MOST_ROWS = 24;

/** `nameOf` gives the word for a part without a name. `only`: just these parts. */
export function boardToDoc(elements: readonly BoardElement[], title: string, nameOf: (role: FlowRole) => string, only?: ReadonlySet<string>): FlowDoc {
	const nodes = elements.filter(isFlowNode).filter((node) => FLOW_ROLES.includes(node.role) && (!only || only.has(node.id)));
	const wanted = new Set(nodes.map((node) => node.id));
	/** One a round, and one goes along: nobody has to write that down. */
	const plain = new Set(nodes.filter((node) => node.role === 'source' && flowRate(node) === 1).map((node) => node.id));
	const things = new Map(elements.filter(isFlowLink).map((link) => [link.id, link.resource?.trim()]));
	const names = new Map<string, string>();
	const taken = new Set<string>();
	for (const node of nodes) {
		const base = node.label.replace(/\s+/g, ' ').trim().slice(0, 80).trim() || nameOf(node.role);
		let name = base;
		for (let n = 2; taken.has(name.toLowerCase()); n++) name = `${base.slice(0, 76).trim()} ${n}`;
		taken.add(name.toLowerCase());
		names.set(node.id, name);
	}
	// Links of the board that carry something, in the order the board shares things out in.
	const links = readFlowMap(elements)
		.links.filter((link) => wanted.has(link.from) && wanted.has(link.to))
		.map((link, i): Link => {
			const thing = things.get(link.id);
			return { id: `l${i}`, from: names.get(link.from)!, to: names.get(link.to)!, amount: link.amount, ...(thing ? { thing } : {}), ...(link.amount === 1 && plain.has(link.from) ? { all: true } : {}) };
		});
	const places = arranged(nodes.map((node) => [node.x + node.width / 2, node.y + node.height / 2]));
	const parts = nodes.map((node, i): Part => {
		const name = names.get(node.id)!;
		const limit = flowLimit(node);
		return {
			id: name,
			kind: node.role,
			name,
			...(places ? { at: places[i] } : {}),
			...(node.role === 'source' ? { gives: flowRate(node) } : {}),
			...(node.role === 'store' && flowStart(node) > 0 ? { start: flowStart(node) } : {}),
			...(node.role === 'store' && limit !== Infinity ? { limit } : {})
		};
	});
	return { ...emptyDoc(), title: title.replace(/\s+/g, ' ').trim(), parts, links };
}

/** The places as columns and rows. Null when they stand too close, too wide or in one long line: then the map lays itself out. */
function arranged(middles: [number, number][]): [number, number][] | null {
	const left = Math.min(...middles.map(([x]) => x));
	const top = Math.min(...middles.map(([, y]) => y));
	const half = (n: number) => Math.round(n * 2) / 2 + 1;
	const places = middles.map(([x, y]): [number, number] => [half((x - left) / COLUMN), half((y - top) / ROW)]);
	const across = Math.max(...places.map(([column]) => column));
	const rows = new Set(places.map(([, row]) => row)).size;
	if (across > MOST_COLUMNS || rows < 2 || Math.max(...places.map(([, row]) => row)) > MOST_ROWS) return null;
	const close = places.some(([x, y], i) => places.some(([a, b], j) => j > i && Math.abs(x - a) < 1 && Math.abs(y - b) < 1));
	return close ? null : places;
}
