/**
 * Cells joined into one, as titles in Excel files are. A merge names its corners by row and column and
 * is stored with the sheet, like a colour rule or a chart. The first cell holds what is shown. The others
 * stay empty; if somebody writes into one of them after all, everything is shown again, cell by cell.
 */
import * as Y from 'yjs';
import { LARGEST_MERGE, MOST_MERGES, cellKey, heads, literal, type CellVersion } from './formula';
import { activeSheet, axes } from './model';
import { admitMerge, admitRoom, coveredBy, placesIn, type Corners } from './sharedLimits';
import { Told } from './told';

export interface Merge extends Corners { id: string }
/** Rows and columns in the order of the sheet, from 0, last ones included. */
export interface Joined { id: string; r0: number; r1: number; c0: number; c1: number }
/** Cells looked at under all merges of a sheet together. It happens at every change, and a file from somebody else can hold any number. */
const MOST_LOOKED_AT = 200_000;
const PREFIX = 'merge:';

export function mergesOf(sheet: Y.Map<unknown>): Merge[] {
	const found: Merge[] = [];
	for (const [key, value] of sheet.entries()) if (key.startsWith(PREFIX) && value && typeof value === 'object') found.push(value as Merge);
	return found.sort((a, b) => a.id.localeCompare(b.id));
}
const isEmpty = (versions: CellVersion[] | undefined) => heads(versions ?? []).every((version) => !version.expression && !version.parseError && (version.literal !== undefined ? version.literal === null || version.literal === '' : literal(version.input) === null));
/** The merges that can be shown: more than one cell, nothing in the covered ones, and none over another. */
export function joinedCells(sheet: Y.Map<unknown>, rows: { id: string }[], columns: { id: string }[], cells: Record<string, CellVersion[]>): Joined[] {
	const list = mergesOf(sheet), found: Joined[] = [];
	if (!list.length) return found;
	const places = placesIn(sheet);
	/** The first and the last one between two corners, which may be gone themselves. The axis is in the order of the sheet, so half of it falls away at each look. */
	const spans = (kind: 'rows' | 'columns', axis: { id: string }[]) => {
		const order = axis.map(({ id }) => ({ id, place: places(kind, id) ?? 0 }));
		const passed = (corner: { id: string; place: number }, itself: boolean) => {
			let low = 0, high = order.length;
			while (low < high) {
				const middle = (low + high) >> 1, one = order[middle];
				if (one.place < corner.place || (one.place === corner.place && (one.id < corner.id || (itself && one.id === corner.id)))) low = middle + 1; else high = middle;
			}
			return low;
		};
		return (a: string, b: string): [number, number] => {
			const x = { id: a, place: places(kind, a) ?? NaN }, y = { id: b, place: places(kind, b) ?? NaN };
			if (Number.isNaN(x.place + y.place)) return [-1, -1];
			const [from, to] = x.place < y.place || (x.place === y.place && a <= b) ? [x, y] : [y, x], start = passed(from, false), end = passed(to, true) - 1;
			return end < start ? [-1, -1] : [start, end];
		};
	};
	const down = spans('rows', rows), across = spans('columns', columns);
	let looked = 0;
	for (const merge of list) {
		const [r0, r1] = down(merge.r0, merge.r1), [c0, c1] = across(merge.c0, merge.c1);
		if (r0 < 0 || c0 < 0 || (r0 === r1 && c0 === c1) || found.some((one) => one.r0 <= r1 && r0 <= one.r1 && one.c0 <= c1 && c0 <= one.c1)) continue;
		const size = (r1 - r0 + 1) * (c1 - c0 + 1);
		if (size > LARGEST_MERGE || looked + size > MOST_LOOKED_AT) continue;
		looked += size;
		let free = true;
		for (let r = r0; r <= r1 && free; r++) for (let c = c0; c <= c1 && free; c++) free = (r === r0 && c === c0) || isEmpty(cells[cellKey(rows[r].id, columns[c].id)]);
		if (free) found.push({ id: merge.id, r0, r1, c0, c1 });
	}
	return found;
}
/** The merges of a file. */
export function storeMerges(sheet: Y.Map<unknown>, list: Corners[]): void {
	for (const { r0, c0, r1, c1 } of list) {
		const id = crypto.randomUUID();
		sheet.set(PREFIX + id, { id, r0, c0, r1, c1 });
	}
}
export function joinCells(data: Y.Map<unknown>, sheetId: string, corners: Corners, origin: unknown): void {
	const sheet = activeSheet(data, sheetId), rows = axes(sheet, 'rows'), columns = axes(sheet, 'columns');
	admitMerge(data);
	const has = (list: { id: string }[], id: string) => list.some((one) => one.id === id);
	if (!has(rows, corners.r0) || !has(rows, corners.r1) || !has(columns, corners.c0) || !has(columns, corners.c1)) throw new Told('office.sheets.rule_gone');
	// One that is hidden, because somebody wrote into its cells, would come back and stand in the way of the new one.
	const covers = coveredBy(placesIn(sheet), corners), inside = (axis: { id: string }[], kind: 'rows' | 'columns') => axis.filter(({ id }) => covers(kind, id));
	const mine = { rows: inside(rows, 'rows'), columns: inside(columns, 'columns') };
	if (mine.rows.length * mine.columns.length > LARGEST_MERGE) throw new Told('office.sheets.largest_merge', { count: LARGEST_MERGE });
	const old = mergesOf(sheet).filter((merge) => { const theirs = coveredBy(placesIn(sheet), merge); return mine.rows.some(({ id }) => theirs('rows', id)) && mine.columns.some(({ id }) => theirs('columns', id)); });
	if (mergesOf(sheet).length - old.length >= MOST_MERGES) throw new Told('office.sheets.most_merges', { count: MOST_MERGES });
	admitRoom(data, corners);
	data.doc!.transact(() => {
		for (const { id } of old) sheet.delete(PREFIX + id);
		storeMerges(sheet, [corners]);
	}, origin);
}
export function splitCells(data: Y.Map<unknown>, sheetId: string, ids: string[], origin: unknown): void {
	const sheet = activeSheet(data, sheetId);
	data.doc!.transact(() => { for (const id of ids) if (sheet.has(PREFIX + id)) sheet.delete(PREFIX + id); }, origin);
}
