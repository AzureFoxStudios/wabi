import type { WhiteboardLayer, WhiteboardPolicy } from './boardTypes';
import type { BoardElement } from './elementTypes';
import { goesOnFrom, withPictureOf } from './layers';

/** The parts of a board everybody on it shares. */
export interface SharedBoard {
	elements: BoardElement[];
	layers: WhiteboardLayer[];
	canvasBgColor?: string;
	policy: WhiteboardPolicy;
}

type Thing = Record<string, unknown>;
type List = 'elements' | 'layers';

/**
 * What this person did to a board and the server has not confirmed. For each thing touched: how it
 * was before (null: it was not there), when it was last touched, and how others can have seen it
 * since, because it was sent and no answer came.
 */
export type OwnChanges = Map<string, { was: Thing | null; at: number; told?: Thing[] }>;

/** Two versions are kept of what was drawn. Where it lies in the pile, and the settings of a layer, are the last one's. */
const drawn = (list: List, field: string): boolean =>
	list === 'layers' ? field === 'assetUrl' : !['updatedAt', 'zIndex', 'layerId'].includes(field);

/** The server gives the fields back in another order, and leaves out what is undefined. */
function equal(a: unknown, b: unknown): boolean {
	if (a === b) return true;
	if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return false;
	const one = a as Thing, other = b as Thing;
	return [...new Set([...Object.keys(one), ...Object.keys(other)])].every((key) => equal(one[key], other[key]));
}

const changedFields = (was: Thing, is: Thing): string[] =>
	[...new Set([...Object.keys(was), ...Object.keys(is)])].filter((key) => key !== 'updatedAt' && !equal(was[key], is[key]));

const byId = (list: { id: string }[]) => new Map(list.map((one) => [one.id, one as unknown as Thing]));
const wholeBoard = ({ canvasBgColor, policy }: SharedBoard): Thing => ({ canvasBgColor, policy });

/** Everything that differs between two pictures of a board: its key, then how it was and is. */
function differences(before: SharedBoard, after: SharedBoard): Array<[string, Thing | null, Thing | null]> {
	const found: Array<[string, Thing | null, Thing | null]> = [];
	for (const list of ['elements', 'layers'] as const) {
		if (before[list] === after[list]) continue;
		const was = byId(before[list]), is = byId(after[list]);
		for (const [id, now] of is) {
			const then = was.get(id) ?? null;
			if (!then || (then !== now && changedFields(then, now).length)) found.push([`${list}:${id}`, then, now]);
		}
		for (const [id, then] of was) if (!is.has(id)) found.push([`${list}:${id}`, then, null]);
	}
	if (!equal(wholeBoard(before), wholeBoard(after))) found.push(['board', wholeBoard(before), wholeBoard(after)]);
	return found;
}

/** This person changed the board from `before` to `after`. */
export function noteOwn(own: OwnChanges, before: SharedBoard, after: SharedBoard, at: number): OwnChanges {
	const next = new Map(own);
	for (const [key, was] of differences(before, after)) next.set(key, { was, ...next.get(key), at });
	return next;
}

function thing(board: SharedBoard, key: string): Thing | null {
	if (key === 'board') return wholeBoard(board);
	const [list, id] = [key.slice(0, key.indexOf(':')) as List, key.slice(key.indexOf(':') + 1)];
	return (board[list].find((one) => one.id === id) as unknown as Thing) ?? null;
}

/** Something of it is on this page only. What is back as it was is not, although the server is still to be told. */
export const wouldLose = (own: OwnChanges, board: SharedBoard): boolean =>
	[...own].some(([key, { was }]) => {
		const now = thing(board, key);
		return was && now ? changedFields(was, now).length > 0 : was !== now;
	});

/** Others can have seen the board like this, although the server has not confirmed it. */
export function tellOwn(own: OwnChanges, board: SharedBoard): OwnChanges {
	return new Map([...own].map(([key, change]) => {
		const now = thing(board, key);
		return [key, now ? { ...change, told: [...(change.told ?? []), now] } : change];
	}));
}

/** Somebody else changed it: that is no change of this person's, and what they erased is gone. */
export function noteOthers(own: OwnChanges, before: SharedBoard, after: SharedBoard): OwnChanges {
	if (!own.size) return own;
	const next = new Map(own);
	for (const [key, was, is] of differences(before, after)) {
		const mine = next.get(key);
		if (!mine) continue;
		if (!is) next.delete(key);
		else if (mine.was && was) next.set(key, { ...mine, was: { ...mine.was, ...Object.fromEntries(changedFields(was, is).map((field) => [field, is[field]])) } });
	}
	return next;
}

/** The server confirmed `saved`, which held everything done until `through`. */
export function confirmOwn(own: OwnChanges, saved: SharedBoard, through: number): OwnChanges {
	return new Map([...own].filter(([, { at }]) => at > through).map(([key, { at }]) => [key, { was: thing(saved, key), at }]));
}

/** The fields of `there` that never were like that here: somebody else changed them. */
const byOthers = (there: Thing, known: Thing[]): string[] =>
	changedFields(known[0], there).filter((field) => !known.some((one) => equal(one[field], there[field])));

/** The fields this person changed, also those that are back as they were: the server can have what was told between. */
const changedHere = (known: Thing[], now: Thing): string[] => [...new Set([...known, now].flatMap((one) => changedFields(known[0], one)))];

/**
 * One thing both have: `there` as the server has it, `now` as it is here, `known` as others can have
 * seen it from here. Null when both changed the same part of it.
 */
function together(list: List, there: Thing, now: Thing, known: Thing[]): Thing | null {
	const theirs = byOthers(there, known), seen = known[known.length - 1], merged = { ...there };
	for (const field of changedHere(known, now)) {
		if (theirs.includes(field)) {
			// They changed it after they saw it as it is here.
			if (equal(seen[field], now[field])) continue;
			if (drawn(list, field) && !equal(there[field], now[field])) return null;
		}
		merged[field] = now[field];
	}
	return merged;
}

/**
 * `theirs`, the board as the server has it, with this person's unconfirmed changes put back on. What
 * somebody else drew stays, what they erased stays away. Where both changed the same part of one
 * element while this person was `away`, theirs stays and this person's is put next to it; `both`
 * counts those. A paint layer is never there twice: of its two pictures the one that goes on from
 * the other is taken, else theirs, and rasterLayers.ts puts this person's strokes on it.
 */
export function mergeOwn(own: OwnChanges, mine: SharedBoard, theirs: SharedBoard, away: boolean, newId: () => string): SharedBoard & { both: number } {
	let both = 0;
	const merge = <T extends { id: string }>(list: List): T[] => {
		const held = byId(mine[list]), there = byId(theirs[list]);
		const merged = [...there].flatMap(([id, one]) => {
			const change = own.get(`${list}:${id}`);
			let now = held.get(id);
			if (!change) return [one];
			if (now && list === 'layers') {
				const picture = goesOnFrom(now, one) ? now : one;
				[one, now] = [withPictureOf(one, picture), withPictureOf(now, picture)];
			}
			const known = [...(change.was ? [change.was] : []), ...(change.told ?? [])];
			// Erased here. What somebody else drew on it meanwhile is theirs and stays.
			if (!now) return away && known.length && byOthers(one, known).some((field) => drawn(list, field)) ? [one] : [];
			if (!known.length || (!away && !change.was)) return [now];
			// With everybody connected each change is seen at once, and the last one counts.
			if (!away) return [{ ...one, ...Object.fromEntries(changedHere(known, now).map((field) => [field, now[field]])) }];
			const result = together(list, one, now, known);
			if (result) return [result];
			both += 1;
			return [one, { ...now, id: newId() }];
		});
		for (const [id, one] of held) if (!there.has(id) && own.get(`${list}:${id}`)?.was === null) merged.push(one);
		return merged as unknown as T[];
	};
	const elements = merge<BoardElement>('elements'), layers = merge<WhiteboardLayer>('layers');
	const board = own.get('board')?.was;
	return {
		elements, layers, both,
		canvasBgColor: board && !equal(board.canvasBgColor, mine.canvasBgColor) ? mine.canvasBgColor : theirs.canvasBgColor,
		policy: board && !equal(board.policy, mine.policy) ? mine.policy : theirs.policy
	};
}
