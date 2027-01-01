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

export type Thing = Record<string, unknown>;
/** Something that differs between two pictures of a board: its key, then how it was and is. Null: it was or is not there. */
export type Difference = [string, Thing | null, Thing | null];
type List = 'elements' | 'layers';

/**
 * What this person did to a board and the server has not confirmed. For each thing touched: how it
 * was before (null: it was not there), when it was last touched, and how others can have seen it
 * since (null: gone) and until when, because it was sent and no answer came.
 */
export type OwnChanges = Map<string, { was: Thing | null; at: number; told?: Array<{ is: Thing | null; at: number }> }>;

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

export const changedFields = (was: Thing, is: Thing): string[] =>
	[...new Set([...Object.keys(was), ...Object.keys(is)])].filter((key) => key !== 'updatedAt' && !equal(was[key], is[key]));

export const pick = (from: Thing, fields: string[]): Thing => Object.fromEntries(fields.map((field) => [field, from[field]]));

const byId = (list: { id: string }[]) => new Map(list.map((one) => [one.id, one as unknown as Thing]));
const wholeBoard = ({ canvasBgColor, policy }: SharedBoard): Thing => ({ canvasBgColor, policy });

export function differences(before: SharedBoard, after: SharedBoard): Difference[] {
	const found: Difference[] = [];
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
export function noteOwn(own: OwnChanges, before: SharedBoard, after: SharedBoard, at: number, changes = differences(before, after)): OwnChanges {
	const next = new Map(own);
	for (const [key, was] of changes) next.set(key, { was, ...next.get(key), at });
	return next;
}

/** What this person erased of others before it was in a saved board, how it was and when. Its owner's save can still bring it. */
export type Erased = Map<string, { was: Thing; at: number }>;
/** After that it was not on its way any more: somebody put it back. The longest save may take eight minutes. */
const STILL_COMING_MS = 10 * 60_000;

/** `erased` after these changes of this person. `own` has them too, and `saved` is the board as the server has it. */
export function noteErased(erased: Erased, own: OwnChanges, changes: Difference[], saved: { elements?: object[]; layers?: object[] } | null): Erased {
	const next = new Map(erased);
	let stored: Set<string> | null = null;
	for (const [key, , is] of changes) {
		const was = own.get(key)?.was;
		if (is) next.delete(key);
		else if (was) {
			stored ??= new Set((['elements', 'layers'] as const).flatMap((list) => (saved?.[list] ?? []).map((one) => `${list}:${(one as { id?: string }).id}`)));
			if (!stored.has(key)) next.set(key, { was, at: Date.now() });
		}
	}
	return next;
}

/** The save came. From now on erasing it is a change like any other, until the server confirms it. */
export function eraseAgain(own: OwnChanges, erased: Erased, saved: SharedBoard, at: number): { own: OwnChanges; erased: Erased } {
	if (!erased.size) return { own, erased };
	const there = new Set([...saved.elements.map(({ id }) => `elements:${id}`), ...saved.layers.map(({ id }) => `layers:${id}`)]);
	const waiting = [...erased].filter(([, { at }]) => Date.now() - at < STILL_COMING_MS), came = waiting.filter(([key]) => there.has(key));
	return {
		own: came.length ? new Map([...own, ...came.filter(([key]) => !own.has(key)).map(([key, { was }]): [string, { was: Thing; at: number }] => [key, { was, at }])]) : own,
		erased: new Map(waiting.filter(([key]) => !there.has(key)))
	};
}

export function thing(board: SharedBoard, key: string): Thing | null {
	if (key === 'board') return wholeBoard(board);
	const [list, id] = [key.slice(0, key.indexOf(':')) as List, key.slice(key.indexOf(':') + 1)];
	return (board[list].find((one) => one.id === id) as unknown as Thing) ?? null;
}

const alike = (one: Thing | null, other: Thing | null): boolean => one && other ? !changedFields(one, other).length : one === other;

/** Something of it is on this page only. What is back as it was is not, although the server is still to be told. */
export const wouldLose = (own: OwnChanges, board: SharedBoard): boolean =>
	[...own].some(([key, { was }]) => !alike(was, thing(board, key)));

/**
 * `board` is as the server has it, with this person's changes on it, and `changed` is what differs. How others can have
 * seen a thing is kept until a save is confirmed. So is what they saw differently and was changed back here: they can
 * still have it on screen, and would save it like that. `live`, or when it was sent before: somebody can also have missed
 * that what this person drew was erased again.
 */
export function stillTold(own: OwnChanges, mine: SharedBoard, board: SharedBoard, changed: OwnChanges, live = false): OwnChanges {
	const next = new Map(changed);
	for (const [key, { was, at, told }] of noteOthers(own, mine, board)) {
		const now = thing(board, key), known = next.get(key);
		if (known) next.set(key, { ...known, told });
		else if (told?.some(({ is }) => !alike(is, now)) && !thing(mine, key) === !now) next.set(key, { was: now, at, told });
		else if ((live || told?.length) && !was && !now && !thing(mine, key)) next.set(key, { was, at, told });
	}
	return next;
}

/** What somebody else saved left these things here as they were. So a save that is under way still holds them. */
export function sameAsBefore(own: OwnChanges, before: OwnChanges, mine: SharedBoard, board: SharedBoard): OwnChanges {
	const kept = [...own].filter(([key]) => before.has(key)), was = new Map(kept.length ? differences(mine, board).map(([key]) => [key, true]) : []);
	return new Map([...own].map(([key, change]) => [key, before.has(key) && !was.has(key) ? { ...change, at: before.get(key)!.at } : change]));
}

/** Others can have seen the board like this, although the server has not confirmed it. `keys`: only these things. */
export function tellOwn(own: OwnChanges, board: SharedBoard, at = 0, keys?: Set<string>): OwnChanges {
	return new Map([...own].map(([key, change]) =>
		[key, !keys || keys.has(key) ? { ...change, told: [...(change.told ?? []), { is: thing(board, key), at }] } : change]));
}

/** Somebody else changed it: that is no change of this person's, and what they erased is gone. */
export function noteOthers(own: OwnChanges, before: SharedBoard, after: SharedBoard, changes = own.size ? differences(before, after) : []): OwnChanges {
	if (!own.size) return own;
	const next = new Map(own);
	for (const [key, was, is] of changes) {
		const mine = next.get(key);
		if (!mine) continue;
		if (!is) next.delete(key);
		else if (was) {
			const theirs = pick(is, changedFields(was, is)), heard = (one: Thing | null) => one && { ...one, ...theirs };
			next.set(key, { ...mine, was: heard(mine.was), told: mine.told?.map((one) => ({ ...one, is: heard(one.is) })) });
		}
	}
	return next;
}

/**
 * `theirs`, the board as the server has it, with what this person `heard` from others and nobody has saved yet: things that
 * others are still moving do not jump back because somebody saved something else.
 */
export function withHeard(theirs: SharedBoard, heard: Iterable<string>, own: OwnChanges, mine: SharedBoard): SharedBoard {
	const shown = { elements: new Map(), layers: new Map() } as Record<List, Map<string, Thing | null>>;
	const elements = byId(mine.elements), layers = byId(mine.layers);
	for (const key of heard) {
		const [list, id] = [key.slice(0, key.indexOf(':')) as List, key.slice(key.indexOf(':') + 1)];
		const change = own.get(key);
		// With something of this person's on it: as it is for the others.
		shown[list]?.set(id, change ? change.was : (list === 'layers' ? layers : elements).get(id) ?? null);
	}
	const put = <T extends { id: string }>(list: T[], of: Map<string, Thing | null>): T[] => {
		if (!of.size) return list;
		const there = new Set(list.map(({ id }) => id));
		return [...list.map((one) => of.has(one.id) ? of.get(one.id) : one), ...[...of].map(([id, one]) => there.has(id) ? null : one)].filter(Boolean) as unknown as T[];
	};
	return { ...theirs, elements: put(theirs.elements, shown.elements), layers: put(theirs.layers, shown.layers) };
}

/**
 * The server confirmed `saved`, which held everything done until `through`. What is not in it and was there before
 * somebody else has erased, unless this person did and then took that back: it is not something new.
 */
export function confirmOwn(own: OwnChanges, saved: SharedBoard, through: number): OwnChanges {
	return new Map([...own].filter(([, { at }]) => at > through).map(([key, { was, at, told }]) =>
		[key, { was: thing(saved, key) ?? (told?.some(({ is }) => !is) ? null : was), at, told: told?.filter((one) => one.at > through) }]));
}

/** The fields of `there` that never were like that here: somebody else changed them. */
const byOthers = (there: Thing, known: Thing[]): string[] =>
	changedFields(known[0], there).filter((field) => !known.some((one) => equal(one[field], there[field])));

/**
 * The fields this person changed, also those that are back as they were: the server can have what was told between. If it
 * has something else, somebody changed that, and this person in the end did not. `live`: what others change is heard
 * before it is saved, so that something else is a place on the way of what this person moved. But for the order and the
 * layer of things: those change at once, and there is nothing on the way.
 */
function changedHere(there: Thing, known: Thing[], now: Thing, live = false): string[] {
	const theirs = byOthers(there, known).filter((field) => !live || ['order', 'zIndex', 'layerId'].includes(field));
	return [...new Set([...known, now].flatMap((one) => changedFields(known[0], one)))].filter((field) => !theirs.includes(field) || !equal(known[0][field], now[field]));
}

/**
 * One thing both have: `there` as the server has it, `now` as it is here, `known` as others can have
 * seen it from here. Null when both changed the same part of it.
 */
function together(list: List, there: Thing, now: Thing, known: Thing[]): Thing | null {
	const theirs = byOthers(there, known), seen = known[known.length - 1], merged = { ...there };
	for (const field of changedHere(there, known, now)) {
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
			const known = [change.was, ...(change.told ?? []).map(({ is }) => is)].filter((is) => is !== null);
			// Erased here. What somebody else drew on it meanwhile is theirs and stays.
			if (!now) return away && known.length && byOthers(one, known).some((field) => drawn(list, field)) ? [one] : [];
			if (!known.length || (!away && !change.was)) return [now];
			// With everybody connected each change is seen at once, and the last one counts.
			if (!away) return [{ ...one, ...pick(now, changedHere(one, known, now, true)) }];
			const result = together(list, one, now, known);
			if (result) return [result];
			both += 1;
			return [one, { ...now, id: newId() }];
		});
		for (const [id, one] of held) {
			const change = there.has(id) ? undefined : own.get(`${list}:${id}`);
			// It was not there before, or somebody else saved the board while it was gone here.
			if (change && (!change.was || change.told?.some(({ is }) => !is))) merged.push(one);
		}
		return merged as unknown as T[];
	};
	const elements = merge<BoardElement>('elements'), layers = merge<WhiteboardLayer>('layers');
	const board = own.get('board'), there = wholeBoard(theirs), now = wholeBoard(mine);
	const whole = board ? { ...there, ...pick(now, changedHere(there, [board.was!, ...(board.told ?? []).map(({ is }) => is!)], now)) } : there;
	return { elements, layers, both, ...(whole as Pick<SharedBoard, 'canvasBgColor' | 'policy'>) };
}
