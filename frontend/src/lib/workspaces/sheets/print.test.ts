import { expect, test } from 'bun:test';
import { hasTitles, planPages, printedRow, type Paper, type PaperCell } from './print';

const text = (value: string, look?: PaperCell['look']): PaperCell => ({ text: value, look });
const number = (value: string): PaperCell => ({ text: value, number: true });
const paper = (rows: Paper['rows'], widths: number[], joined: Paper['joined'] = []): Paper => ({ rows, widths, joined });
const shown = (sheet: Paper, r: number, part?: number[]) => { const plan = planPages(sheet); return printedRow(sheet, plan, part ?? plan.parts[0], r).map(({ cell, across, down }) => [cell?.text ?? '', across, down]); };

test('the paper stands up when it can, lies down when it must, and then the columns go over several pages', () => {
	const of = (count: number) => planPages(paper([[]], Array(count).fill(100)));
	expect(of(4)).toMatchObject({ wide: false, scale: 1 });
	expect(of(8)).toMatchObject({ wide: false, scale: 0.875 });
	expect(of(12).wide).toBe(true);
	expect(of(12).parts).toHaveLength(1);
	expect(of(12).scale).toBeCloseTo(0.808, 3);
	const many = of(30);
	expect(many.parts.length).toBeGreaterThan(1);
	for (const part of many.parts) expect(part.length * 100 * many.scale).toBeLessThanOrEqual(970);
	// Every column once, and the first one in front of each stretch.
	expect(many.parts.every((part) => part[0] === 0)).toBe(true);
	expect([0, ...many.parts.flatMap((part) => part.slice(1))]).toEqual(Array.from({ length: 30 }, (_, c) => c));
});
test('a very wide first column is not repeated', () => {
	const plan = planPages(paper([[]], [600, ...Array(20).fill(100)]));
	expect(plan.parts.flat()).toEqual(Array.from({ length: 21 }, (_, c) => c));
});
test('a column is as wide as its longest number', () => {
	expect(planPages(paper([[number('฿1,234,567,890.00')], [text('a very long text that is allowed to wrap onto a second line')]], [60])).widths[0]).toBeGreaterThan(150);
	expect(planPages(paper([[text('a very long text that is allowed to wrap onto a second line')]], [60])).widths).toEqual([60]);
	// A number in cells joined over two columns has the room of both.
	expect(planPages(paper([[number('1,234,567,890.00'), undefined]], [60, 60], [{ r0: 0, r1: 0, c0: 0, c1: 1 }])).widths).toEqual([60, 60]);
});
test('a long text runs on over the empty cells next to it, never over a filled one', () => {
	const widths = [80, 80, 80, 80], title = 'What we spent in December';
	expect(shown(paper([[text(title), undefined, undefined, undefined]], widths), 0)).toEqual([[title, 3, 1], ['', 1, 1]]);
	expect(shown(paper([[text(title), undefined, number('5'), undefined]], widths), 0)).toEqual([[title, 2, 1], ['5', 1, 1], ['', 1, 1]]);
	expect(shown(paper([[text(title), text('', { border: true }), undefined, undefined]], widths), 0)[0]).toEqual([title, 1, 1]);
	expect(shown(paper([[text(title, { wrap: true }), undefined, undefined, undefined]], widths), 0)[0]).toEqual([title, 1, 1]);
	expect(shown(paper([[number('123456789012345'), undefined, undefined, undefined]], widths), 0)[0]).toEqual(['123456789012345', 1, 1]);
});
test('joined cells are one cell on paper, on each stretch of pages', () => {
	const sheet = paper([[text('Title'), undefined, undefined], [undefined, undefined, number('1')], [number('2'), number('3'), number('4')]], [80, 80, 80], [{ r0: 0, r1: 1, c0: 0, c1: 1 }]);
	expect(shown(sheet, 0)).toEqual([['Title', 2, 2], ['', 1, 1]]);
	expect(shown(sheet, 1)).toEqual([['1', 1, 1]]);
	expect(shown(sheet, 0, [0, 2])).toEqual([['Title', 1, 2], ['', 1, 1]]);
	expect(shown(sheet, 2, [0, 2])).toEqual([['2', 1, 1], ['4', 1, 1]]);
	expect(shown(sheet, 1, [0, 2])).toEqual([['1', 1, 1]]);
});
test('only a row of names over numbers stands on top of every page', () => {
	const names = [text('What'), text('Amount')];
	expect(hasTitles(paper([names, [text('Rent'), number('640')]], [80, 80]))).toBe(true);
	expect(hasTitles(paper([[text('Household')], [text('Rent'), number('640')]], [80, 80]))).toBe(false);
	expect(hasTitles(paper([[text('Rent'), number('640')], [text('Food'), number('215')]], [80, 80]))).toBe(false);
	expect(hasTitles(paper([[text('one'), text('two')], [text('three'), text('four')]], [80, 80]))).toBe(false);
	expect(hasTitles(paper([], []))).toBe(false);
});
