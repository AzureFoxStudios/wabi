/** A cut and paste as the worker compares it (otherResults.ts): the workbook as it was and as it is right after. */
import type { Place } from './follow';
import { cellKey, heads, type WorkbookSnapshot } from './formula';

export interface Move { before: WorkbookSnapshot; after: WorkbookSnapshot; from: Place[]; to: Place[] }
export const hasFormulas = (book: WorkbookSnapshot) => book.sheets.some(({ cells }) => Object.values(cells).some((all) => all.some(({ expression }) => expression)));
const keyOf = ({ sheet, row, column }: Place) => `${sheet}/${cellKey(row, column)}`;

/** A move somebody made here: the entry it wrote, where its formulas went, which formulas it wrote over, and which show another result since. */
export interface Told { sheet: string; cell: string; entry: string; went: Map<string, Place>; over: Set<string>; places: Place[] }
export function toldOf({ before, after, from, to }: Move): Told | null {
	const cells = new Map(before.sheets.map((sheet) => [sheet.id, sheet.cells])), [{ sheet, row, column }] = to, cell = cellKey(row, column);
	const formula = (place: Place) => heads(cells.get(place.sheet)?.[cellKey(place.row, place.column)] ?? []).some(({ expression }) => expression);
	const went = new Map(from.flatMap((place, i): [string, Place][] => (formula(place) ? [[keyOf(place), to[i]]] : []))), over = new Set(to.filter(formula).map(keyOf));
	const entry = heads(after.sheets.find(({ id }) => id === sheet)?.cells[cell] ?? [])[0]?.id;
	return entry ? { sheet, cell, entry, went, over, places: [] } : null;
}
/** What there is to say now: not about a move that was undone, not about a formula that is gone, and about a moved one where it stands. */
export function stillOther(told: Told[], book: WorkbookSnapshot): Place[] {
	if (!told.some(({ places }) => places.length)) return [];
	const sheets = new Map(book.sheets.map((sheet) => [sheet.id, sheet])), valid = told.filter(({ sheet, cell, entry }) => sheets.get(sheet)?.cells[cell]?.some(({ id }) => id === entry));
	const now = new Map<string, Place>(), axes = new Map<string, { rows: Set<string>; columns: Set<string> }>();
	valid.forEach(({ places }, i) => {
		const later = valid.slice(i + 1);
		for (const place of places) {
			let at: Place | undefined = place;
			for (const { went, over } of later) at = at && (went.get(keyOf(at)) ?? (over.has(keyOf(at)) ? undefined : at));
			if (at) now.set(keyOf(at), at);
		}
	});
	return [...now.values()].filter(({ sheet: id, row, column }) => {
		const sheet = sheets.get(id);
		if (!sheet || !heads(sheet.cells[cellKey(row, column)] ?? []).some(({ expression }) => expression)) return false;
		if (!axes.has(id)) axes.set(id, { rows: new Set(sheet.rows.map(({ id }) => id)), columns: new Set(sheet.columns.map(({ id }) => id)) });
		return axes.get(id)!.rows.has(row) && axes.get(id)!.columns.has(column);
	});
}
