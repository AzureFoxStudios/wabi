import { expect, test } from 'bun:test';
import { fillValues } from './fillSeries';
import { dateToSerial } from './formulaFunctions';
import { saysMoment, wayOf } from './typing';

const inputs = (source: string[], count: number) => fillValues(source, count).map((cell) => cell.input);

test('two numbers continue the series by their step', () => {
	expect(inputs(['1', '2'], 3)).toEqual(['3', '4', '5']);
	expect(inputs(['10', '20', '30'], 2)).toEqual(['40', '50']);
	expect(inputs(['5', '3'], 3)).toEqual(['1', '-1', '-3']);
	expect(inputs(['0.1', '0.2'], 2)).toEqual(['0.3', '0.4']);
});

test('a single number is copied, not counted up', () => {
	expect(inputs(['7'], 3)).toEqual(['7', '7', '7']);
});

test('a single text ending in a number counts up, keeping leading zeros', () => {
	expect(inputs(['Item 1'], 3)).toEqual(['Item 2', 'Item 3', 'Item 4']);
	expect(inputs(['A007'], 2)).toEqual(['A008', 'A009']);
	expect(inputs(['Q9'], 2)).toEqual(['Q10', 'Q11']);
});

test('text without a trailing number is copied', () => {
	expect(inputs(['hello'], 2)).toEqual(['hello', 'hello']);
	expect(inputs(['1 apple'], 2)).toEqual(['1 apple', '1 apple']);
});

test('several mixed cells repeat in order', () => {
	expect(inputs(['a', 'b'], 5)).toEqual(['a', 'b', 'a', 'b', 'a']);
	expect(inputs(['1', 'x'], 3)).toEqual(['1', 'x', '1']);
});

test('formulas are copied and report how far they have moved', () => {
	expect(fillValues(['=A1*2'], 3)).toEqual([{ input: '=A1*2', shift: 1 }, { input: '=A1*2', shift: 2 }, { input: '=A1*2', shift: 3 }]);
	// a block of two repeats; the second pass has moved two cells from where it came
	expect(fillValues(['=A1', '=B1'], 4).map((cell) => cell.shift)).toEqual([2, 2, 4, 4]);
});

test('nothing to fill, nothing to write', () => {
	expect(fillValues([], 3)).toEqual([]);
	expect(fillValues(['1'], 0)).toEqual([]);
});

test('a single day goes on with the next one, two days keep their distance', () => {
	expect(fillValues(['46386'], 3, true).map((cell) => cell.input)).toEqual(['46387', '46388', '46389']);
	expect(fillValues(['46386', '46393'], 2, true).map((cell) => cell.input)).toEqual(['46400', '46407']);
	expect(fillValues(['=TODAY()'], 1, true)).toEqual([{ input: '=TODAY()', shift: 1 }]);
});

test('what is dragged equals what is typed', () => {
	const typed = (clock: string) => String(clock.split(':').reduce((sum, part, i) => sum + Number(part) * [3600, 60][i], 0) / 86400);
	expect(inputs([typed('8:00'), typed('8:30')], 4)).toEqual(['9:00', '9:30', '10:00', '10:30'].map(typed));
	expect(inputs(['1e-11', '2e-11'], 1)).toEqual(['3e-11']);
	expect(inputs(['0.3', '0.2'], 2)).toEqual(['0.1', '0']);
	expect(inputs(['46386.25', '46386.5'], 2)).toEqual(['46386.75', '46387']);
});

test('days a month apart go on month by month', () => {
	const day = (y: number, m: number, d: number) => String(dateToSerial(y, m, d));
	expect(fillValues([day(2026, 1, 1), day(2026, 2, 1)], 3, true).map((cell) => cell.input)).toEqual([day(2026, 3, 1), day(2026, 4, 1), day(2026, 5, 1)]);
	expect(fillValues([day(2026, 1, 31), day(2026, 2, 28)], 2, true).map((cell) => cell.input)).toEqual([day(2026, 3, 31), day(2026, 4, 30)]);
	expect(fillValues([day(2024, 2, 29), day(2025, 2, 28)], 3, true).map((cell) => cell.input)).toEqual([day(2026, 2, 28), day(2027, 2, 28), day(2028, 2, 29)]);
	expect(fillValues([day(2026, 1, 1), day(2026, 1, 8)], 1, true).map((cell) => cell.input)).toEqual([day(2026, 1, 15)]);
});

test('a day kept as text stays a day', () => {
	expect(inputs(['2026-12-30'], 3)).toEqual(['2026-12-31', '2027-01-01', '2027-01-02']);
	expect(inputs(["'2026-12-30"], 3)).toEqual(["'2026-12-31", "'2027-01-01", "'2027-01-02"]);
	expect(inputs(["'2026-11-30", "'2026-12-31"], 2)).toEqual(["'2027-01-31", "'2027-02-28"]);
	const filled = (text: string, tag = 'en-US') => fillValues([text], 2, false, (one) => saysMoment(one, wayOf(tag))).map((cell) => cell.input);
	for (const text of ['08:59', '23:59', '08:59:59', '30/12/2026', '30.12.2026', '30/12/26', '30 Dec 2026', '30 Dec 26', 'Dec 30 2026', 'Dec 30, 2026', '2026/12/30', "'08:59", "'30/12/2026", 'Mon 08:59', '09:00-17:00']) expect(filled(text)).toEqual([text, text]);
	expect(filled('30 de diciembre de 2026', 'es')).toEqual(Array(2).fill('30 de diciembre de 2026'));
	expect(filled('30 ธ.ค. 2569', 'th')).toEqual(Array(2).fill('30 ธ.ค. 2569'));
	for (const [text, next] of [['Room 12/3', 'Room 12/4'], ['Week 9', 'Week 10'], ['Week 5 Report 2026', 'Week 5 Report 2027'], ['Building 3 Room 1001', 'Building 3 Room 1002'], ['12-A-1001', '12-A-1002'], ['Shelf 3, 1001', 'Shelf 3, 1002'], ['John 3:16', 'John 3:17']]) expect(filled(text)[0]).toBe(next);
});
