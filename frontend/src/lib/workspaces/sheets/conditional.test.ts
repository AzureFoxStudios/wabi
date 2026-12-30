import { describe, expect, test } from 'bun:test';
import { cfMatches, cfResolve, cfStyleAt, cfSummary, validateCfRule, type CfRule } from './conditional';

const rule = (patch: Partial<CfRule>): CfRule => ({ id: 'x', r0: 'r1', c0: 'c1', r1: 'r3', c1: 'c1', op: 'gt', a: '10', fill: '#ffc7ce', order: 0, ...patch });

describe('conditional formatting conditions', () => {
    test('numeric comparisons only match numbers', () => {
        expect(cfMatches({ op: 'gt', a: '10' }, 11)).toBe(true);
        expect(cfMatches({ op: 'gt', a: '10' }, 10)).toBe(false);
        expect(cfMatches({ op: 'gte', a: '10' }, 10)).toBe(true);
        expect(cfMatches({ op: 'lt', a: '10' }, '9')).toBe(false);
        expect(cfMatches({ op: 'lte', a: '10' }, 10)).toBe(true);
        expect(cfMatches({ op: 'between', a: '5', b: '1' }, 3)).toBe(true);
        expect(cfMatches({ op: 'between', a: '1', b: '5' }, 6)).toBe(false);
        expect(cfMatches({ op: 'gt', a: '0' }, null)).toBe(false);
    });
    test('equality compares numbers as numbers and text without case', () => {
        expect(cfMatches({ op: 'eq', a: '7' }, 7)).toBe(true);
        expect(cfMatches({ op: 'eq', a: 'Overdue' }, 'overdue')).toBe(true);
        expect(cfMatches({ op: 'neq', a: 'Paid' }, 'Open')).toBe(true);
        expect(cfMatches({ op: 'eq', a: '007' }, '007')).toBe(true);
    });
    test('text conditions', () => {
        expect(cfMatches({ op: 'contains', a: 'ver' }, '🔴 Overdue')).toBe(true);
        expect(cfMatches({ op: 'notcontains', a: 'paid' }, 'Open')).toBe(true);
        expect(cfMatches({ op: 'begins', a: 'inv' }, 'INV-0001')).toBe(true);
        expect(cfMatches({ op: 'ends', a: '01' }, 'INV-0001')).toBe(true);
        expect(cfMatches({ op: 'contains', a: '' }, 'anything')).toBe(false);
    });
    test('a rule about letters means what was typed, and one about size its number', () => {
        const typed = (op: CfRule['op'], a: string, counts: number, shown: string) => cfMatches({ op, a }, counts, false, shown);
        expect([typed('contains', '2024', 45448, '2024-06-05'), typed('begins', '202', 45448, '2024-06-05'), typed('ends', '05', 45448, '2024-06-05'), typed('notcontains', '2024', 45448, '2024-06-05')]).toEqual([true, true, true, false]);
        expect([typed('eq', '2024-06-05', 45448, '2024-06-05'), typed('neq', '2024-06-05', 45448, '2024-06-05'), typed('eq', '1200', 1200, '1,200'), typed('eq', '1,200', 1200, '1,200')]).toEqual([true, false, true, true]);
        expect([typed('gt', '1000', 1200, '1,200'), typed('lt', '1', 0.5, '50%'), cfMatches({ op: 'eq', a: '50%' }, 0.5)]).toEqual([true, true, true]);
    });
    test('empty, not empty and error', () => {
        expect(cfMatches({ op: 'empty' }, null)).toBe(true);
        expect(cfMatches({ op: 'empty' }, '')).toBe(true);
        expect(cfMatches({ op: 'empty' }, 0)).toBe(false);
        expect(cfMatches({ op: 'notempty' }, 0)).toBe(true);
        expect(cfMatches({ op: 'error' }, null, true)).toBe(true);
        expect(cfMatches({ op: 'error' }, 5, false)).toBe(false);
        expect(cfMatches({ op: 'gt', a: '1' }, 5, true)).toBe(false);
    });
});

describe('conditional formatting ranges and precedence', () => {
    const place: Record<string, number> = { r1: 0, r2: 1, r3: 2, r4: 3, c1: 0, c2: 1 }, places = (_kind: string, id: string) => place[id];
    test('a rule only styles cells inside its range', () => {
        const resolved = cfResolve([rule({})], places);
        expect(cfStyleAt(resolved, 'r2', 'c1', 50, false)).toEqual({ fill: '#ffc7ce' });
        expect(cfStyleAt(resolved, 'r4', 'c1', 50, false)).toBeUndefined();
        expect(cfStyleAt(resolved, 'r2', 'c2', 50, false)).toBeUndefined();
        expect(cfStyleAt(resolved, 'r2', 'c1', 5, false)).toBeUndefined();
    });
    test('reversed corners still cover the rows between them, and an unknown corner covers nothing', () => {
        const colours = (r0: string, r1: string) => ['r1', 'r2', 'r3', 'r4'].filter((row) => cfStyleAt(cfResolve([rule({ r0, r1 })], places), row, 'c1', 50, false));
        expect(colours('r3', 'r1')).toEqual(['r1', 'r2', 'r3']);
        expect(colours('r1', 'gone')).toEqual([]);
    });
    test('the first matching rule wins each property; later rules fill the gaps', () => {
        const resolved = cfResolve([rule({ id: 'a', order: 0, fill: '#ffc7ce' }), rule({ id: 'b', order: 1, fill: '#c6efce', color: '#006100', bold: true })], places);
        expect(cfStyleAt(resolved, 'r1', 'c1', 99, false)).toEqual({ fill: '#ffc7ce', color: '#006100', bold: true });
    });
});

describe('conditional formatting validation', () => {
    test('rejects incomplete or unsafe rules', () => {
        expect(() => validateCfRule({ op: 'gt', a: 'abc', fill: '#ffc7ce' })).toThrow(/numeric/);
        expect(() => validateCfRule({ op: 'between', a: '1', fill: '#ffc7ce' })).toThrow(/both/);
        expect(() => validateCfRule({ op: 'contains', a: '', fill: '#ffc7ce' })).toThrow(/value/);
        expect(() => validateCfRule({ op: 'empty', fill: 'red' })).toThrow(/hexadecimal/);
        expect(() => validateCfRule({ op: 'empty' })).toThrow(/fill color/);
        expect(() => validateCfRule({ op: 'bogus' as never, fill: '#ffc7ce' })).toThrow(/condition/);
        expect(() => validateCfRule({ op: 'gt', a: '1', color: '#9c0006' })).not.toThrow();
    });
    test('summaries read naturally', () => {
        expect(cfSummary({ op: 'gt', a: '100' })).toBe('cell is greater than “100”');
        expect(cfSummary({ op: 'between', a: '1', b: '5' })).toBe('cell is between 1 and 5');
        expect(cfSummary({ op: 'empty' })).toBe('cell is empty');
    });
});

import * as Y from 'yjs';
import { addCfRule, axes, cfRules, initialize, orderedSheets, removeAxis, removeCfRule, reorderRows, setStyle } from './model';
import { placesIn } from './sharedLimits';

describe('conditional formatting storage', () => {
    function book() {
        const doc = new Y.Doc(), data = doc.getMap('data'); initialize(data);
        const { id, value } = orderedSheets(data)[0];
        return { doc, data, id, rows: axes(value, 'rows'), columns: axes(value, 'columns'), sheet: value };
    }
    test('rules are stored per sheet, ordered, shared through sync, and removable', () => {
        const b = book(), range = { r0: b.rows[1].id, r1: b.rows[9].id, c0: b.columns[2].id, c1: b.columns[2].id };
        const first = addCfRule(b.data, b.id, { ...range, op: 'gt', a: '100', fill: '#ffc7ce', color: '#9c0006' }, 'test');
        const second = addCfRule(b.data, b.id, { ...range, op: 'empty', fill: '#ffeb9c' }, 'test');
        expect(cfRules(b.sheet).map(rule => rule.id)).toEqual([first.id, second.id]);
        const copy = new Y.Doc(); Y.applyUpdate(copy, Y.encodeStateAsUpdate(b.doc));
        const copied = orderedSheets(copy.getMap('data'))[0].value;
        expect(cfRules(copied)).toHaveLength(2);
        removeCfRule(b.data, b.id, first.id, 'test');
        expect(cfRules(b.sheet).map(rule => rule.id)).toEqual([second.id]);
    });
    test('a rule keeps all its rows when somebody keeps a sort order for everybody', () => {
        const b = book(), ids = b.rows.map(row => row.id), at = (from: number, to: number) => ({ r0: ids[from], r1: ids[to], c0: b.columns[2].id, c1: b.columns[2].id });
        addCfRule(b.data, b.id, { ...at(1, 5), op: 'gt', a: '1', bold: true }, 'test');
        addCfRule(b.data, b.id, { ...at(9, 7), op: 'gt', a: '1', bold: true }, 'test');
        removeAxis(b.data, b.id, 'rows', ids[7], 'test');
        // The two corners of the first rule end up side by side.
        const now = [0, 3, 1, 5, 2, 4, 6, 9, 8, ...ids.keys()].filter((row, i, all) => row !== 7 && all.indexOf(row) === i).map(row => ids[row]);
        reorderRows(b.data, b.id, now, 'test');
        const seen = () => cfResolve(cfRules(b.sheet), placesIn(b.sheet)).map(({ covers }) => axes(b.sheet, 'rows').flatMap((row, i) => covers('rows', row.id) ? [i + 1] : []));
        expect(seen()).toEqual([[2, 3, 4, 5, 6], [8, 9]]);
        // Once more the other way round: a removed corner has not come back.
        reorderRows(b.data, b.id, now.toReversed(), 'test');
        expect(seen()).toEqual([[2, 3, 4, 5, 6], [8, 9]]);
    });
    test('a rule without any of its rows left colors no others after a kept sort order', () => {
        const b = book(), ids = b.rows.map(row => row.id), column = b.columns[0].id;
        addCfRule(b.data, b.id, { r0: ids[4], r1: ids[6], c0: column, c1: column, op: 'gt', a: '1', bold: true }, 'test');
        for (const row of ids.slice(4, 7)) removeAxis(b.data, b.id, 'rows', row, 'test');
        reorderRows(b.data, b.id, ids.filter((_, i) => i < 4 || i > 6).toReversed(), 'test');
        const [{ covers }] = cfResolve(cfRules(b.sheet), placesIn(b.sheet));
        expect(axes(b.sheet, 'rows').filter(row => covers('rows', row.id))).toEqual([]);
    });
    test('invalid rules, missing rows and the rule cap are refused', () => {
        const b = book(), range = { r0: b.rows[0].id, r1: b.rows[0].id, c0: b.columns[0].id, c1: b.columns[0].id };
        expect(() => addCfRule(b.data, b.id, { ...range, op: 'gt', a: 'x', fill: '#ffc7ce' }, 'test')).toThrow(/numeric/);
        expect(() => addCfRule(b.data, b.id, { ...range, r1: 'missing', op: 'empty', fill: '#ffc7ce' }, 'test')).toThrow(/removed/);
        for (let i = 0; i < 50; i++) addCfRule(b.data, b.id, { ...range, op: 'empty', fill: '#ffc7ce' }, 'test');
        expect(() => addCfRule(b.data, b.id, { ...range, op: 'empty', fill: '#ffc7ce' }, 'test')).toThrow(/up to 50/);
    });
    test('text color is validated like fill color', () => {
        const b = book(), cell = [{ row: b.rows[0].id, column: b.columns[0].id }];
        setStyle(b.data, b.id, cell, { color: '#9c0006' }, 'test');
        expect(() => setStyle(b.data, b.id, cell, { color: 'red' }, 'test')).toThrow(/hexadecimal/);
    });
});
