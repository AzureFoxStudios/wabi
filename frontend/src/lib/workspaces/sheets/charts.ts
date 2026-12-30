/**
 * Charts of a spreadsheet. A chart says which cells it draws and how; the numbers stay in the cells. Like
 * a colour rule it names its corners by row and column, so it follows them when rows are added or moved,
 * and it is stored with the sheet: everybody sees it, and it is there again tomorrow.
 */
import * as Y from 'yjs';
import type { Scalar } from './formula';
import { Told } from './told';
import { activeSheet, axes } from './model';
import { admitChart } from './sharedLimits';

export const CHART_KINDS = ['bar', 'line', 'pie'] as const;
export type ChartKind = (typeof CHART_KINDS)[number];
export interface SheetChart { id: string; kind: ChartKind; r0: string; c0: string; r1: string; c1: string; order: number }
export const MOST_CHARTS = 10;
const PREFIX = 'chart:';

export function chartsOf(sheet: Y.Map<unknown>): SheetChart[] {
	const found: SheetChart[] = [];
	for (const [key, value] of sheet.entries()) {
		const chart = value as SheetChart;
		if (key.startsWith(PREFIX) && chart && CHART_KINDS.includes(chart.kind)) found.push(chart);
	}
	return found.sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
}
export function addChart(data: Y.Map<unknown>, sheetId: string, input: Omit<SheetChart, 'id' | 'order'>, origin: unknown): SheetChart {
	const sheet = activeSheet(data, sheetId), there = chartsOf(sheet);
	admitChart(data);
	const has = (kind: 'rows' | 'columns', id: string) => axes(sheet, kind).some((axis) => axis.id === id);
	if (!has('rows', input.r0) || !has('rows', input.r1) || !has('columns', input.c0) || !has('columns', input.c1)) throw new Told('office.sheets.rule_gone');
	if (there.length >= MOST_CHARTS) throw new Told('office.sheets.most_charts', { count: MOST_CHARTS });
	const { kind, r0, c0, r1, c1 } = input, chart: SheetChart = { id: crypto.randomUUID(), kind, r0, c0, r1, c1, order: there.reduce((top, one) => Math.max(top, one.order), -1) + 1 };
	data.doc!.transact(() => sheet.set(PREFIX + chart.id, chart), origin);
	return chart;
}
export function changeChart(data: Y.Map<unknown>, sheetId: string, id: string, patch: Partial<Omit<SheetChart, 'id' | 'order'>>, origin: unknown): void {
	const sheet = activeSheet(data, sheetId), chart = sheet.get(PREFIX + id) as SheetChart | undefined;
	if (chart) data.doc!.transact(() => sheet.set(PREFIX + id, { ...chart, ...patch }), origin);
}
export function removeChart(data: Y.Map<unknown>, sheetId: string, id: string, origin: unknown): void {
	const sheet = activeSheet(data, sheetId);
	if (sheet.has(PREFIX + id)) data.doc!.transact(() => sheet.delete(PREFIX + id), origin);
}

/* ---- What a chart draws ---- */

/** `at`: the column its numbers stand in, or the row where the chart is turned. */
export interface Series { name: string; values: (number | null)[]; at: number }
export interface Drawn {
	labels: string[];
	series: Series[];
	/** Whether each row is a line or a set of bars, instead of each column. */
	turned: boolean;
	/** What didn't fit. */
	left: { rows: number; columns: number };
}
export const MOST_NAMES = 60, MOST_SERIES = 6;
const upTo = (count: number) => Array.from({ length: count }, (_, i) => i);

/**
 * The first column names the rows, each further one is a line or a set of bars, and the words, years or days on top
 * of the numbers name them. Twelve months side by side are read the other way round, as in Excel: whichever there is
 * more of goes along the bottom. A single column of numbers goes without names. `day`: whether a cell shows a day,
 * which is a name for a number and never one to draw.
 */
export function drawn(rows: number, columns: number, raw: (r: number, c: number) => Scalar | undefined, shown: (r: number, c: number) => string, day: (r: number, c: number) => boolean = () => false): Drawn {
	const numeric = (r: number, c: number) => typeof raw(r, c) === 'number' && Number.isFinite(raw(r, c) as number), alone = columns === 1, words = (r: number, c: number) => shown(r, c).trim();
	const year = (r: number, c: number) => { const found = raw(r, c); return typeof found === 'number' && Number.isInteger(found) && found >= 1900 && found <= 2100; };
	const beside = upTo(columns).slice(alone ? 0 : 1), none: Drawn = { labels: [], series: [], turned: false, left: { rows: 0, columns: 0 } };
	const inBody = (c: number, top: number) => upTo(rows).slice(top).filter((r) => numeric(r, c));
	// Days or years on top, in a row of their own: 2025 and 2026 name what lies below them.
	const top = beside.filter((c) => numeric(0, c)), namesOnTop = !alone && rows > 1 && top.length > 0
		&& (top.every((c) => day(0, c) && !inBody(c, 1).every((r) => day(r, c)))
			|| (top.length > 1 && !numeric(0, 0) && top.every((c, i) => year(0, c) && (!i || (raw(0, c) as number) === (raw(0, top[i - 1]) as number) + 1)) && top.some((c) => inBody(c, 1).some((r) => !year(r, c)))));
	const list = beside.filter((c) => { const body = inBody(c, namesOnTop ? 1 : 0); return body.length > 0 && !body.every((r) => day(r, c)); });
	if (!list.length) return none;
	const first = Math.min(...list.map((c) => inBody(c, namesOnTop ? 1 : 0)[0]));
	// The last row of words above the numbers names the columns; a title above that belongs to the sheet.
	const head = namesOnTop ? 0 : upTo(first).reverse().find((r) => list.some((c) => words(r, c))) ?? -1;
	// Somebody's empty month is a gap. Only a row with neither a name nor a number is no row at all.
	const used = upTo(rows).slice(head + 1).filter((r) => list.some((c) => numeric(r, c)) || (!alone && words(r, 0)));
	const turned = list.length > used.length, along = turned ? list : used, across = turned ? used : list;
	const name = (at: number, isRow: boolean) => (isRow ? (alone ? '' : words(at, 0)) : head < 0 ? '' : words(head, at));
	const kept = along.slice(0, MOST_NAMES), sets = across.slice(0, MOST_SERIES), over = [along.length - kept.length, across.length - sets.length];
	return {
		labels: kept.map((at, i) => name(at, !turned) || String(i + 1)),
		series: sets.map((at) => ({ at, name: name(at, turned), values: kept.map((one) => { const [r, c] = turned ? [at, one] : [one, at]; return numeric(r, c) ? (raw(r, c) as number) : null; }) })),
		turned,
		left: turned ? { rows: over[1], columns: over[0] } : { rows: over[0], columns: over[1] }
	};
}

/** Round numbers for the lines behind a chart, from below the smallest value to above the largest; 0 is always there. */
export function ticks(low: number, high: number, about = 4): number[] {
	const from = Math.min(0, low), to = Math.max(0, high) || (from ? 0 : 1), span = to - from, rough = span / about, power = 10 ** Math.floor(Math.log10(rough));
	const step = [1, 2, 2.5, 5, 10].map((times) => times * power).find((size) => size >= rough * 0.999)!;
	const first = Math.floor(from / step + 1e-9), last = Math.max(first + 1, Math.ceil(to / step - 1e-9));
	return Array.from({ length: last - first + 1 }, (_, i) => Number(((first + i) * step).toPrecision(12)));
}
