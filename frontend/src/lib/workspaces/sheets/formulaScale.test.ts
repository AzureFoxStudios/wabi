import { expect, test } from 'bun:test';
import { calculate } from './calculate';
import { parseFormula, type Axis, type SheetSnapshot, type WorkbookSnapshot } from './formula';
import { createScaleFixture } from '../../../../scripts/office-scale-fixture';

function summary(book: WorkbookSnapshot, inputs: string[]): SheetSnapshot {
    const sheet: SheetSnapshot = {
        id: 'summary', name: 'Summary',
        rows: inputs.map((_, i) => ({ id: `s${i}`, position: i })), columns: [{ id: 'value', position: 0 }], cells: {}
    };
    book.sheets.push(sheet);
    inputs.forEach((input, i) => {
        const key = `s${i}|value`;
        sheet.cells[key] = [{ id: `summary-${i}`, cell: key, input, parents: [], expression: parseFormula(input, book, sheet.id) }];
    });
    return sheet;
}

test('axis lookup work is linear in axes, not populated cells times row count', () => {
    const book = createScaleFixture(1000, 20);
    let rowReads = 0, columnReads = 0;
    book.sheets[0].rows = book.sheets[0].rows.map((row): Axis => ({ position: row.position, get id() { rowReads++; return row.id; } }));
    book.sheets[0].columns = book.sheets[0].columns.map((column): Axis => ({ position: column.position, get id() { columnReads++; return column.id; } }));
    const result = calculate(book);
    expect(Object.keys(result.values).length).toBe(20000);
    expect(result.errors).toEqual({});
    expect(rowReads).toBeLessThanOrEqual(2000);
    expect(columnReads).toBeLessThanOrEqual(40);
});

test('calculates 200,000 values and cross-sheet totals without changing input', () => {
    const book = createScaleFixture();
    summary(book, ['=SUM(Data!A1:T5000)', '=SUM(Data!A5001:T10000)', '=A1+A2']);
    const before = JSON.stringify(book.sheets[0].cells['r9999|c19']);
    const started = performance.now(), result = calculate(book), elapsedMs = performance.now() - started;
    expect(result.errors).toEqual({});
    expect(Object.keys(result.values).length).toBe(200003);
    expect(result.values['data/r0|c0']).toBe(1);
    expect(result.values['data/r9999|c19']).toBe(200000);
    expect(result.values['summary/s0|value']).toBe(100000 * 100001 / 2);
    expect(result.values['summary/s2|value']).toBe(200000 * 200001 / 2);
    expect(JSON.stringify(book.sheets[0].cells['r9999|c19'])).toBe(before);
    console.log(JSON.stringify({ fixture: 'calculation-only-200000-cells', elapsedMs, outputCells: Object.keys(result.values).length, errors: 0 }));
}, 30000);

test('new snapshots rebuild row positions and preserve stable references after reordering', () => {
    const book = createScaleFixture(3, 2);
    summary(book, ['=Data!A2', '=SUM(Data!A1:A2)']);
    expect(calculate(book).values['summary/s0|value']).toBe(3);
    expect(calculate(book).values['summary/s1|value']).toBe(4);
    const rows = book.sheets[0].rows;
    book.sheets[0].rows = [rows[0], rows[2], rows[1]];
    expect(calculate(book).values['summary/s0|value']).toBe(3);
    expect(calculate(book).values['summary/s1|value']).toBe(9);
    book.sheets[0].rows = [rows[0], rows[2]];
    const removed = calculate(book);
    expect(removed.errors['summary/s0|value']).toBe('#REF!');
    expect(removed.errors['summary/s1|value']).toBe('#REF!');
    expect(removed.values['summary/s0|value']).toBeUndefined();
});

test('a sum over a whole full sheet, and many of them', () => {
    const book = createScaleFixture();
    const sheet = summary(book, Array.from({ length: 50 }, () => '=SUM(Data!A1:T10000)'));
    const result = calculate(book);
    expect(result.errors).toEqual({});
    for (const key of Object.keys(sheet.cells)) expect(result.values[`${sheet.id}/${key}`]).toBe(200000 * 200001 / 2);
}, 30000);

test('a workbook that asks for far too much says so in the cells it leaves out, in bearable time', () => {
    const book = createScaleFixture();
    const sheet = summary(book, Array.from({ length: 4000 }, () => '=SUM(Data!A1:T10000)'));
    const started = performance.now(), result = calculate(book), elapsedMs = performance.now() - started;
    for (const key of Object.keys(sheet.cells)) {
        const id = `${sheet.id}/${key}`;
        expect(Object.hasOwn(result.values, id) !== Object.hasOwn(result.errors, id)).toBe(true);
    }
    expect(result.values['summary/s0|value']).toBe(200000 * 200001 / 2);
    expect(result.errors['summary/s3999|value']).toBe('#LIMIT!');
    // The page gives up on a calculation after 30 seconds.
    expect(elapsedMs).toBeLessThan(20000);
    console.log(JSON.stringify({ fixture: 'far-too-much', elapsedMs }));
}, 60000);

/** Column A holds 1 to `rows`; `formula(n)` stands in column B of row n, and the cells were typed in the given order. */
function running(rows: number, formula: (n: number) => string, order: 'down' | 'up' | 'mixed') {
    const sheet: SheetSnapshot = {
        id: 'list', name: 'List', cells: {},
        rows: Array.from({ length: rows }, (_, i) => ({ id: `r${i}`, position: i })), columns: [{ id: 'a', position: 0 }, { id: 'b', position: 1 }]
    };
    const book: WorkbookSnapshot = { sheets: [sheet] };
    const at = (i: number) => order === 'down' ? i : order === 'up' ? rows - 1 - i : (i * 7919) % rows;
    for (let i = 0; i < rows; i++) {
        const row = at(i), key = `r${row}|b`, input = formula(row + 1);
        sheet.cells[key] = [{ id: `b${row}`, cell: key, input, parents: [], expression: parseFormula(input, book, 'list') }];
        sheet.cells[`r${row}|a`] = [{ id: `a${row}`, cell: `r${row}|a`, input: String(row + 1), literal: row + 1, parents: [] }];
    }
    return book;
}
for (const order of ['down', 'up', 'mixed'] as const) {
    test(`a running balance over ten thousand rows, typed ${order}`, () => {
        const started = performance.now();
        const balance = calculate(running(10000, (n) => n === 1 ? '=A1' : `=B${n - 1}+A${n}`, order));
        const totals = calculate(running(10000, (n) => `=SUM($A$1:A${n})`, order));
        const before = calculate(running(3000, (n) => n === 1 ? '=A1' : `=SUM(B$1:B${n - 1})`, order));
        const elapsedMs = performance.now() - started;
        for (const result of [balance, totals]) {
            expect(result.errors).toEqual({});
            for (const n of [1, 2, 500, 9999, 10000]) expect(result.values[`list/r${n - 1}|b`]).toBe(n * (n + 1) / 2);
        }
        expect(before.errors['list/r1|b']).toBeUndefined();
        expect(before.values['list/r9|b']).toBe(256);
        console.log(JSON.stringify({ fixture: `running-${order}`, elapsedMs }));
    }, 60000);
}

test('cycles and competing values still produce explicit diagnostics', () => {
    const book = createScaleFixture(1, 2), sheet = book.sheets[0];
    sheet.cells['r0|c0'] = [{ id: 'a', cell: 'r0|c0', input: '=B1', parents: [], expression: parseFormula('=B1', book, sheet.id) }];
    sheet.cells['r0|c1'] = [{ id: 'b', cell: 'r0|c1', input: '=A1', parents: [], expression: parseFormula('=A1', book, sheet.id) }];
    const cycle = calculate(book);
    expect(cycle.errors['data/r0|c0']).toBe('#CYCLE!'); expect(cycle.errors['data/r0|c1']).toBe('#CYCLE!');
    sheet.cells['r0|c0'] = [{ id: 'one', cell: 'r0|c0', input: '12', parents: [] }, { id: 'two', cell: 'r0|c0', input: '13', parents: [] }];
    const conflict = calculate(book);
    expect(conflict.errors['data/r0|c0']).toBe('#CONFLICT!'); expect(conflict.errors['data/r0|c1']).toBe('#CONFLICT!');
});

/** `rows` cells where each one hands on the cell below it, first row first, and the last one holds 7. */
function handedOn(formula: (n: number) => string, rows: number) {
    const cells: SheetSnapshot['cells'] = {}, sheet: SheetSnapshot = { id: 'list', name: 'List', cells, rows: Array.from({ length: rows }, (_, i) => ({ id: `r${i}`, position: i })), columns: [{ id: 'a', position: 0 }, { id: 'b', position: 1 }] };
    const book: WorkbookSnapshot = { sheets: [sheet] };
    for (let row = 0; row < rows; row++) {
        const key = `r${row}|a`, input = row === rows - 1 ? '7' : formula(row + 1);
        cells[key] = [{ id: key, cell: key, input, parents: [], ...(input === '7' ? {} : { expression: parseFormula(input, book, 'list') }) }];
    }
    return calculate(book);
}
test('ten thousand cells that only hand on another one all arrive', () => {
    for (const formula of [(n: number) => `=A${n + 1}`, (n: number) => `=IF(B1="",A${n + 1},B1)`, (n: number) => `=INDEX(A${n + 1}:B${n + 1},1)`]) {
        const { values, errors } = handedOn(formula, 10000);
        expect(errors).toEqual({});
        expect(values['list/r0|a']).toBe(7);
    }
}, 30000);
test('a column of RANK and one of COUNTIF over ten thousand rows', () => {
    const result = calculate(running(10000, (n) => n % 2 ? `=RANK(A${n},A$1:A$10000)` : '=COUNTIF(A$1:A$10000,">5000")', 'down'));
    expect(result.errors).toEqual({});
    expect(result.values['list/r0|b']).toBe(10000);
    expect(result.values['list/r1|b']).toBe(5000);
}, 60000);
