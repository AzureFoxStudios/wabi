import type { WhiteboardDocument } from './boardTypes';
import { changedFields, type Thing } from './boardOwn';

// A save that says only what changed. The server puts it into the stored board by the same rule as `applyChange` here
// (core/crates/wabi-server/src/api/whiteboard_change.rs); boardChange.cases.json is run by the tests of both.

/** One thing: all of it (`put`), only the fields that differ (`set`, `unset`), or it is gone. Nothing in `set` means that it is as it was. */
export type ThingChange = { id: string } & ({ put: Thing } | { set: Thing; unset?: string[] } | { gone: true });
type List = 'elements' | 'layers';
const LISTS: List[] = ['elements', 'layers'];

export interface BoardChange {
	elements?: ThingChange[];
	layers?: ThingChange[];
	/** What belongs to no single thing: the colour, who may draw, where it opens. */
	board?: { set?: Thing; unset?: string[] };
}

/** The fields of `now` that are different, and those it no longer has. */
export function fieldsOf(was: Thing, now: Thing, fields = changedFields(was, now)): { set: Thing; unset?: string[] } {
	const unset = fields.filter((field) => now[field] === undefined);
	return { set: Object.fromEntries(fields.filter((field) => now[field] !== undefined).map((field) => [field, now[field]])), ...(unset.length ? { unset } : {}) };
}

/** What has to be said about one thing, so that whoever has `was`, or one of `told`, gets `now`. Null: it is not there. */
export function changeOfThing(id: string, was: Thing | null, now: Thing | null, told: Array<Thing | null> = []): ThingChange {
	if (!now) return { id, gone: true };
	if (!was || told.includes(null)) return { id, put: now };
	const fields = [...new Set([was, ...told].flatMap((one) => changedFields(one!, now)))];
	// When it was last touched is not worth a save, but it goes along.
	if (fields.length && was.updatedAt !== now.updatedAt) fields.push('updatedAt');
	return { id, ...fieldsOf(was, now, fields) };
}

const withFields = (thing: Thing, { set, unset }: { set?: Thing; unset?: string[] }): Thing => {
	const next = { ...thing, ...set };
	for (const field of unset ?? []) delete next[field];
	return next;
};

function applyToList(things: Thing[], changes: ThingChange[]): Thing[] | null {
	const byId = new Map(changes.map((change) => [change.id, change])), there = new Set<string>();
	const next = things.flatMap((thing) => {
		const change = byId.get(thing.id as string);
		if (!change) return [thing];
		there.add(change.id);
		if ('gone' in change) return [];
		return ['put' in change ? change.put : withFields(thing, change)];
	});
	for (const change of changes) {
		if (there.has(change.id)) continue;
		if ('put' in change) next.push(change.put);
		// Fields of something that is not there: that change was made on another board.
		else if ('set' in change && (Object.keys(change.set).length || change.unset?.length)) return null;
	}
	return next;
}

/** The board with this change in it, as the server has it then. Null if it does not fit. What is new goes to the end of its list. */
export function applyChange(document: WhiteboardDocument, change: BoardChange, version: number): WhiteboardDocument | null {
	const next = withFields(document, change.board ?? {});
	for (const list of LISTS) {
		const things = applyToList((document[list] ?? []) as unknown as Thing[], change[list] ?? []);
		if (!things) return null;
		next[list] = things;
	}
	return { ...next, version } as WhiteboardDocument;
}

/** Which things it is about, as boardOwn.ts names them. */
export const keysOf = (change: BoardChange): string[] =>
	LISTS.flatMap((list) => (change[list] ?? []).map(({ id }) => `${list}:${id}`));
