/** A cut and paste as the worker compares it (otherResults.ts): the workbook as it was and as it is right after. */
import type { Place } from './follow';
import { cellKey, heads, type WorkbookSnapshot } from './formula';

export interface Move { before: WorkbookSnapshot; after: WorkbookSnapshot; from: Place[]; to: Place[] }
export const hasFormulas = (book: WorkbookSnapshot) => book.sheets.some(({ cells }) => Object.values(cells).some((all) => all.some(({ expression }) => expression)));
const keyOf = ({ sheet, row, column }: Place) => `${sheet}/${cellKey(row, column)}`;

/** A move somebody made here: the entry it wrote, where its formulas went, and which formulas show another result since. */
export interface Told { sheet: string; cell: string; entry: string; went: Map<string, Place>; places: Place[] }
export function toldOf({ before, after, from, to }: Move): Told | null {
	const cells = new Map(before.sheets.map((sheet) => [sheet.id, sheet.cells])), went = new Map<string, Place>(), [{ sheet, row, column }] = to, cell = cellKey(row, column);
	from.forEach((place, i) => { if (heads(cells.get(place.sheet)?.[cellKey(place.row, place.column)] ?? []).some(({ expression }) => expression)) went.set(keyOf(place), to[i]); });
	const entry = heads(after.sheets.find(({ id }) => id === sheet)?.cells[cell] ?? [])[0]?.id;
	return entry ? { sheet, cell, entry, went, places: [] } : null;
}
/** What there is to say now: not about a move that was undone, not about a formula that is gone, and about a moved one where it stands. */
export function stillOther(told: Told[], book: WorkbookSnapshot): Place[] {
	const sheets = new Map(book.sheets.map((sheet) => [sheet.id, sheet])), valid = told.filter(({ sheet, cell, entry }) => sheets.get(sheet)?.cells[cell]?.some(({ id }) => id === entry));
	const now = valid.flatMap(({ places }, i) => places.map((place) => valid.slice(i + 1).reduce((at, { went }) => went.get(keyOf(at)) ?? at, place)));
	return [...new Map(now.map((place) => [keyOf(place), place])).values()].filter(({ sheet: id, row, column }) => {
		const sheet = sheets.get(id);
		return !!sheet && heads(sheet.cells[cellKey(row, column)] ?? []).some(({ expression }) => expression) && sheet.rows.some(({ id }) => id === row) && sheet.columns.some(({ id }) => id === column);
	});
}
