import { expect, test } from 'bun:test';
import { references, sortRows, stretches, takesSeveral } from './viewRows';
import type { Scalar } from './formula';

test('rows picked in a sorted or filtered view are written with the numbers of the sheet', () => {
	expect(stretches([4, 1, 2])).toEqual([[1, 2], [4, 4]]);
	expect(references([1, 2, 3], 1, 1)).toBe('B2:B4');
	expect(references([6, 1, 3, 2], 1, 1)).toBe('B2:B4,B7');
	expect(references([0, 2], 0, 2)).toBe('A1:C1,A3:C3');
	expect(references([8], 3, 3)).toBe('D9');
});

test('several ranges only where a function takes any number of them', () => {
	const at = (text: string) => takesSeveral(text, text.length);
	expect(at('=SUM(2*')).toBe(false);
	expect(at('=SUM(A1-')).toBe(false);
	expect(at('=SUM(A1, ')).toBe(true);
	expect(takesSeveral('=SUM(A1*2)', 5, 7)).toBe(false);
	expect(takesSeveral('=SUM(A1)', 5, 7)).toBe(true);
	expect(at('=SUM(')).toBe(true);
	expect(at('=IF(A1>1,SUM(')).toBe(true);
	expect(at('=TEXTJOIN(", ",TRUE,')).toBe(true);
	expect(at('=TEXTJOIN(')).toBe(false);
	expect(at('=SUMIF(')).toBe(false);
	expect(at('=SUM(VLOOKUP(')).toBe(false);
	expect(at('=')).toBe(false);
});

const order = (values: (Scalar | undefined | '#')[], down = false) =>
	sortRows(values, (value) => ({ value: value === '#' ? undefined : value, failed: value === '#' }), down);

test('numbers sort by size, not by how they look', () => {
	expect(order([10, 9, -5, 1.5, 1.25, 0.5])).toEqual([-5, 0.5, 1.25, 1.5, 9, 10]);
	expect(order([10, 9, -5, 1.5, 1.25, 0.5], true)).toEqual([10, 9, 1.5, 1.25, 0.5, -5]);
});

test('numbers, text, yes/no, errors; empty cells last in both directions', () => {
	expect(order([undefined, 'b', '#', true, 3, '', 'A', null])).toEqual([3, 'A', 'b', true, '#', undefined, '', null]);
	expect(order([undefined, 'b', '#', true, 3, 'A'], true)).toEqual(['#', true, 'b', 'A', 3, undefined]);
	expect(order(['Item 10', 'Item 2'])).toEqual(['Item 2', 'Item 10']);
});

test('equal rows keep the order of the sheet in both directions', () => {
	const rows = [{ n: 1, id: 'a' }, { n: 0, id: 'b' }, { n: 1, id: 'c' }];
	const ids = (down: boolean) => sortRows(rows, ({ n }) => ({ value: n, failed: false }), down).map(({ id }) => id);
	expect(ids(false)).toEqual(['b', 'a', 'c']);
	expect(ids(true)).toEqual(['a', 'c', 'b']);
});
