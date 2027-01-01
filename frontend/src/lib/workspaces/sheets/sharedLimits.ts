/**
 * What may go into a shared spreadsheet. The server checks the whole workbook at every change, its
 * history included, so one thing it doesn't take holds up everything typed after it. It names what it
 * takes beyond the first version in `sheetRules`; an older server names nothing. The newer things then
 * stay out of a shared spreadsheet: model.ts asks here before it changes anything, and the person is
 * told why. A private spreadsheet has no such limits.
 */
import * as Y from 'yjs';
import { FIRST_FUNCTIONS, columnName, type Axis, type CellVersion, type Expr } from './formula';
import type { CellStyle } from './model';
import type { ProtectedRange } from '../bridge';
import type { CfRule } from './conditional';

/** The names the server uses (RULES in workspace_sheets.rs). */
export type SheetRule = 'functions' | 'underline' | 'color' | 'colorRules' | 'times' | 'whole' | 'charts' | 'merges' | 'codes';
/** The server's answer; null while it has never answered this device. */
export type Takes = ReadonlySet<string> | null;

/** Thrown before anything is changed. SheetsGrid and SheetsWorkspace say it in words. */
export class NotTaken extends Error {
    /** `answered`: the server has said what it takes, so asking again won't help. `name`: the function, or where a long formula is. */
    constructor(readonly what: Exclude<SheetRule, 'codes'> | 'long' | 'full', readonly answered: boolean, readonly name = '') { super(`Not for this shared spreadsheet: ${what} ${name}`.trim()); }
}
/** What isn't a function goes by a name from the language files. Nobody misses a number code (`codes`), so it is left out without a word. */
export const THINGS: Record<Exclude<SheetRule, 'functions' | 'codes'>, string> = {
    underline: 'office.sheets.thing_underline', color: 'office.sheets.thing_color', colorRules: 'office.sheets.thing_color_rules', times: 'office.sheets.thing_times', whole: 'office.sheets.thing_whole', charts: 'office.sheets.thing_charts', merges: 'office.sheets.thing_merges'
};

const shared = new WeakMap<Y.Map<unknown>, Takes>();
/** From now on only what the server takes goes into this workbook. */
export function limitTo(data: Y.Map<unknown>, takes: Takes): void { shared.set(data, takes); }
export function limitLike(data: Y.Map<unknown>, other: Y.Map<unknown>): void { if (shared.has(other)) shared.set(data, shared.get(other)!); }
/** The server takes 12 MB and 300,000 values, the history included (`walk` in workspace_crdt.rs). Some room is left to go on writing. */
const MOST_VALUES = 295_000, MOST_BYTES = 11 * 1024 * 1024;
const roomy = new WeakSet<Y.Map<unknown>>();
/**
 * For a change that was tried out on a copy. The copy weighs what the server gets. The workbook on this device weighs
 * more, with everything Undo and Redo hold on to, and asking it again could stop the change halfway.
 */
export function withRoom(data: Y.Map<unknown>, change: () => void): void { roomy.add(data); try { change(); } finally { roomy.delete(data); } }
/** Asked before anything is written into a shared spreadsheet; `more`: what is about to go in. */
export function admitRoom(data: Y.Map<unknown>, more: unknown = null): void {
    if (!shared.has(data) || roomy.has(data)) return;
    let count = 0, letters = 0, traces = 0;
    const walk = (value: unknown): void => {
        count++;
        if (typeof value === 'string') letters += value.length;
        else if (typeof value === 'object' && value !== null) for (const inner of Object.values(value)) walk(inner);
    };
    walk(more);
    walk(data.toJSON());
    // What was changed or taken back leaves a trace each time, and an order kept for everybody one for every row.
    for (const pieces of data.doc!.store.clients.values()) traces += pieces.length;
    // A letter takes up to three bytes, and every value its name. Only near the end is it worth writing the file to weigh it.
    if (count > MOST_VALUES || (letters * 3 + count * 24 + traces * 16 > MOST_BYTES && Y.encodeStateAsUpdate(data.doc!).byteLength + JSON.stringify(more).length > MOST_BYTES)) throw new NotTaken('full', true);
}

function need(data: Y.Map<unknown>, rule: Exclude<SheetRule, 'codes'>, name = ''): void {
    if (!shared.has(data)) return;
    const takes = shared.get(data) ?? null;
    if (!takes?.has(rule)) throw new NotTaken(rule, !!takes, name);
}
const parts = (expr: Expr): Expr[] => expr.type === 'binary' ? [expr.left, expr.right] : expr.type === 'unary' ? [expr.value] : expr.type === 'call' ? expr.args : [];
function* functionsIn(expr: Expr): Iterable<string> {
    if (expr.type === 'call') yield expr.name;
    for (const part of parts(expr)) yield* functionsIn(part);
}
const hasWhole = (expr: Expr): boolean => expr.type === 'range' ? !!expr.whole : parts(expr).some(hasWhole);
/** Every server's limit on one formula: 48 steps deep, 512 parts, and 64 levels as stored (it lies on the fifth). */
export function fitsShared(expr: Expr): boolean {
    let count = 0;
    const fits = (part: Expr, step: number, level: number): boolean =>
        ++count <= 512 && step <= 48 && level + (part.type === 'range' ? 2 : 1) <= 64
        && parts(part).every((inner) => fits(inner, step + 1, level + (part.type === 'call' ? 2 : 1)));
    return fits(expr, 0, 5);
}
export function admitFormula(data: Y.Map<unknown>, expr: Expr | undefined): void {
    if (!expr || !shared.has(data)) return;
    if (!fitsShared(expr)) throw new NotTaken('long', true);
    if (hasWhole(expr)) need(data, 'whole');
    for (const name of functionsIn(expr)) if (!FIRST_FUNCTIONS.includes(name)) need(data, 'functions', name);
}
const isTime = (style: CellStyle) => style.format === 'time' || style.format === 'datetime';
/** Whether a time can be kept as one here; otherwise 12:30 stays text. */
export const takesTimes = (data: Y.Map<unknown>): boolean => !shared.has(data) || !!shared.get(data)?.has('times');
const NEWER_STYLES = ['underline', 'color'] as const;
/**
 * The change as this server takes it: taking an underline or a colour off again needs nothing new. `along`: the look
 * comes with pasted or filled cells, which must not stay out because of a colour.
 */
export function admitStyle(data: Y.Map<unknown>, patch: CellStyle, along = false): CellStyle {
    const admitted = { ...patch };
    if (shared.has(data) && !shared.get(data)?.has('codes')) delete admitted.code;
    if (isTime(admitted)) need(data, 'times');
    for (const rule of NEWER_STYLES) {
        if (!(rule in admitted) || !shared.has(data) || shared.get(data)?.has(rule)) continue;
        if (admitted[rule] && !along) need(data, rule);
        delete admitted[rule];
    }
    return admitted;
}
export function admitColorRule(data: Y.Map<unknown>): void { need(data, 'colorRules'); }
export function admitChart(data: Y.Map<unknown>): void { need(data, 'charts'); }
export function admitMerge(data: Y.Map<unknown>): void { need(data, 'merges'); }
/** Whether a chart can stay in the file here; otherwise only the person who made it sees it, until they leave. */
export const takesCharts = (data: Y.Map<unknown>): boolean => !shared.has(data) || !!shared.get(data)?.has('charts');

/** "Sheet 1, B7", or the sheet alone when the cell's row or column was removed. */
function placeOf(sheet: Y.Map<unknown>, cell: string): string {
    const at = (kind: 'rows' | 'columns', id: string) => [...(sheet.get(kind) as Y.Map<Axis>).values()]
        .filter((axis) => !axis.removed).sort((a, b) => a.position - b.position || a.id.localeCompare(b.id)).findIndex((axis) => axis.id === id);
    const [row, column] = cell.split('|'), r = at('rows', row), c = at('columns', column);
    return String(sheet.get('name')) + (r < 0 || c < 0 ? '' : `, ${columnName(c)}${r + 1}`);
}
/** What in this workbook, history and removed sheets included, a server that takes `takes` refuses: each thing once. */
export function refusedIn(data: Y.Map<unknown>, takes: Takes): NotTaken[] {
    const found = new Map<string, NotTaken>();
    const refuse = (what: NotTaken['what'], name = '') => found.set(what + name, new NotTaken(what, !!takes, name));
    let long = false;
    const sheets = data.get('sheets');
    if (!(sheets instanceof Y.Map)) return [];
    for (const sheet of (sheets as Y.Map<Y.Map<unknown>>).values()) {
        const ops = sheet.get('ops') as Y.Map<CellVersion>, styles = sheet.get('styles') as Y.Map<CellStyle>;
        for (const { cell, expression } of ops.values()) {
            if (!expression) continue;
            if (!fitsShared(expression)) { if (!long) refuse('long', placeOf(sheet, cell)); long = true; continue; }
            if (!takes?.has('whole') && hasWhole(expression)) refuse('whole');
            if (!takes?.has('functions')) for (const name of functionsIn(expression)) if (!FIRST_FUNCTIONS.includes(name)) refuse('functions', name);
        }
        for (const style of styles.values()) for (const rule of NEWER_STYLES) if (style[rule] && !takes?.has(rule)) refuse(rule);
        if (!takes?.has('times') && [...styles.values()].some(isTime)) refuse('times');
        if (!takes?.has('colorRules') && [...sheet.keys()].some((key) => key.startsWith('cf:'))) refuse('colorRules');
        if (!takes?.has('charts') && [...sheet.keys()].some((key) => key.startsWith('chart:'))) refuse('charts');
        if (!takes?.has('merges') && [...sheet.keys()].some((key) => key.startsWith('merge:'))) refuse('merges');
    }
    return [...found.values()];
}

/** "Not underlined" says nothing, but an older server stumbles over the word itself: it is left out before sharing. So are the number code of a file and the format kept with an entry. */
export function dropIdleStyles(data: Y.Map<unknown>, takes: Takes, origin: unknown): void {
    data.doc!.transact(() => {
        for (const sheet of (data.get('sheets') as Y.Map<Y.Map<unknown>>).values()) {
            const styles = sheet.get('styles') as Y.Map<CellStyle>, ops = sheet.get('ops') as Y.Map<CellVersion>;
            if (!takes?.has('times')) for (const [id, { shows, ...op }] of [...ops]) if (shows) ops.set(id, op);
            for (const [cell, style] of [...styles]) {
                const idle: string[] = NEWER_STYLES.filter((rule) => rule in style && !style[rule] && !takes?.has(rule));
                if ('code' in style && !takes?.has('codes')) idle.push('code');
                if (idle.length) styles.set(cell, Object.fromEntries(Object.entries(style).filter(([key]) => !idle.includes(key))));
            }
        }
    }, origin);
}

/** Where a row or column lies in the sheet's own order; a removed one keeps its place. */
export type Places = (kind: 'rows' | 'columns', id: string) => number | undefined;
export const placesIn = (sheet: Y.Map<unknown>): Places => (kind, id) => (sheet.get(kind) as Y.Map<Axis>).get(id)?.position;
export type Corners = Pick<CfRule, 'r0' | 'r1' | 'c0' | 'c1'>;
/** Which rows and columns lie between a rule's corners, also after one of the corners was removed. */
export function coveredBy(places: Places, rule: Corners): (kind: 'rows' | 'columns', id: string) => boolean {
    const between = (kind: 'rows' | 'columns', from: string, to: string) => {
        const before = (a: string, b: string) => { const x = places(kind, a)!, y = places(kind, b)!; return x < y || (x === y && a <= b); };
        if (places(kind, from) === undefined || places(kind, to) === undefined) return () => false;
        const [first, last] = before(from, to) ? [from, to] : [to, from];
        return (id: string) => places(kind, id) !== undefined && before(first, id) && before(id, last);
    };
    const inside = { rows: between('rows', rule.r0, rule.r1), columns: between('columns', rule.c0, rule.c1) };
    return (kind, id) => inside[kind](id);
}
type Cells = Pick<ProtectedRange, 'rows' | 'columns'>;
/** What is left of a protected range: a removed row or column has nothing to hide any more. */
export function whatIsLeft(sheet: Y.Map<unknown>, range: Cells): Cells {
    const left = (kind: 'rows' | 'columns') => range[kind].filter((id) => (sheet.get(kind) as Y.Map<Axis>).get(id)?.removed !== true);
    return { rows: left('rows'), columns: left('columns') };
}
/**
 * The protected cells a colour rule's area takes in; '' for none. Over even one of them the rule belongs
 * to the owner alone, because it can make the protected number invisible, and nobody else may change
 * which ones it takes in. The server reckons the same way (`rules_over`): in the sheet's own order, not
 * in somebody's sorted view, and every range for itself.
 */
export function protectedUnder(places: Places, rule: Corners, range: Cells): string {
    const covers = coveredBy(places, rule), rows = range.rows.filter((id) => covers('rows', id)).join(), columns = range.columns.filter((id) => covers('columns', id)).join();
    return rows && columns && `${rows}|${columns}`;
}
