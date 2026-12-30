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

export interface Series { name: string; values: (number | null)[] }
export interface Drawn { labels: string[]; series: Series[]; /** Rows that didn't fit. */ left: number }
export const MOST_ROWS = 60, MOST_SERIES = 6;

/**
 * The first column names the rows, each further one is a line or a set of bars, and words on top of the
 * numbers name them. A single column of numbers goes without names.
 */
export function drawn(rows: number, columns: number, raw: (r: number, c: number) => Scalar | undefined, shown: (r: number, c: number) => string): Drawn {
	const numeric = (r: number, c: number) => typeof raw(r, c) === 'number' && Number.isFinite(raw(r, c) as number), alone = columns === 1;
	const list = Array.from({ length: columns }, (_, c) => c).slice(alone ? 0 : 1).filter((c) => Array.from({ length: rows }, (_, r) => r).some((r) => numeric(r, c))).slice(0, MOST_SERIES);
	if (!list.length) return { labels: [], series: [], left: 0 };
	const titled = rows > 1 && !list.some((c) => numeric(0, c)) && list.some((c) => shown(0, c).trim());
	const used = Array.from({ length: rows }, (_, r) => r).slice(titled ? 1 : 0).filter((r) => list.some((c) => numeric(r, c))), kept = used.slice(0, MOST_ROWS);
	return {
		labels: kept.map((r, i) => (alone ? String(i + 1) : shown(r, 0).trim())),
		series: list.map((c) => ({ name: titled ? shown(0, c).trim() : '', values: kept.map((r) => (numeric(r, c) ? (raw(r, c) as number) : null)) })),
		left: used.length - kept.length
	};
}

/** Round numbers for the lines behind a chart, from below the smallest value to above the largest; 0 is always there. */
export function ticks(low: number, high: number, about = 4): number[] {
	const from = Math.min(0, low), to = Math.max(0, high) || (from ? 0 : 1), span = to - from, rough = span / about, power = 10 ** Math.floor(Math.log10(rough));
	const step = [1, 2, 2.5, 5, 10].map((times) => times * power).find((size) => size >= rough * 0.999)!;
	const first = Math.floor(from / step + 1e-9), last = Math.max(first + 1, Math.ceil(to / step - 1e-9));
	return Array.from({ length: last - first + 1 }, (_, i) => Number(((first + i) * step).toPrecision(12)));
}
