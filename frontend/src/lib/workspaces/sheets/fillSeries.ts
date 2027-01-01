/**
 * What dragging the fill handle writes, as pure rules over one column or row of cell inputs.
 *
 * `source` is the selected cells in order (top to bottom, or left to right). The result is the next
 * `count` cells beyond them. Following Excel's AutoFill:
 *  - two or more plain numbers continue the series by their step (1, 2 gives 3, 4, 5);
 *  - a single number, or anything else, is copied; a single day (`days`) goes on with the next one, and days whole
 *    months apart with the next month;
 *  - a single text ending in a number counts up ("Item 1" gives "Item 2"), unless it says a time or a day: 08:60 is none;
 *  - a block of several cells repeats in order.
 * A formula is copied as a formula: `shift` says how far it has moved from the cell it came from, so
 * the caller can move its relative references with `shiftFormulaText`.
 */
import { daysInMonth, parseIsoDate, serialToDate, shiftMonths } from './formulaFunctions';

export interface FilledCell { input: string; shift: number }

const NUMBER = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;

/** 0.1 + 0.2 must read 0.3, not 0.30000000000000004, and half past nine what it is when somebody types it. */
function clean(value: number, largest: number): string {
	const short = Number(value.toFixed(Math.max(0, Math.min(100, 14 - Math.ceil(Math.log10(largest || 1)))))), seconds = value * 86400;
	return String(/\.\d{8,}$/.test(String(short)) && Math.abs(seconds - Math.round(seconds)) < 1e-5 ? Math.round(seconds) / 86400 : short);
}
/** Days a whole number of months apart go on that way: 1 January, 1 February, 1 March. So do the last days of months. */
function months(days: number[]): { step: number; last: boolean } | null {
	const dates = days.map(serialToDate);
	if (days.length < 2 || !dates.every((date) => date !== null)) return null;
	const at = dates.map(({ y, m }) => y * 12 + m), step = at[1] - at[0], last = dates.every(({ y, m, d }) => d === daysInMonth(y, m));
	return step && (last || dates.every(({ d }) => d === dates[0].d)) && at.every((month, i) => month === at[0] + step * i) ? { step, last } : null;
}

/** `moment`: whether a text says a day or a time in the way of the person's language, as from a CSV file. */
export function fillValues(source: string[], count: number, days = false, moment = (_text: string) => false): FilledCell[] {
	const k = source.length;
	if (k === 0 || count <= 0) return [];
	const trimmed = source.map((input) => input.trim());
	// 2026-12-30 kept as text, as from a CSV file, goes on as text.
	// So does '2026-12-30, typed with the sign that makes a text of it.
	const sign = trimmed.every((input) => input.startsWith("'")) ? "'" : '', written = trimmed.map((input) => parseIsoDate(input.slice(sign.length)));
	if (!days && written.every((day) => day !== null)) return fillValues(written.map(String), count, true).map(({ input }) => { const date = serialToDate(Number(input)); return { input: date ? `${sign}${date.y}-${String(date.m).padStart(2, '0')}-${String(date.d).padStart(2, '0')}` : input, shift: 0 }; });
	if ((k >= 2 || days) && trimmed.every((input) => NUMBER.test(input))) {
		const numbers = trimmed.map(Number), calendar = days && numbers.every(Number.isInteger) ? months(numbers) : null;
		if (calendar) return Array.from({ length: count }, (_, i) => ({ input: String(shiftMonths(numbers[0], calendar.step * (k + i), calendar.last) ?? numbers[k - 1]), shift: 0 }));
		const step = k === 1 ? 1 : (numbers[k - 1] - numbers[0]) / (k - 1), largest = Math.max(...numbers.map(Math.abs), Math.abs(numbers[k - 1] + step * count));
		return Array.from({ length: count }, (_, i) => ({ input: clean(numbers[k - 1] + step * (i + 1), largest), shift: 0 }));
	}
	if (k === 1 && !source[0].startsWith('=') && !NUMBER.test(trimmed[0]) && !moment(trimmed[0])) {
		const counted = /^(.*?)(\d+)$/.exec(source[0]);
		if (counted) {
			const width = counted[2].length;
			const first = Number(counted[2]);
			// Keep leading zeros ("A007" gives "A008") by padding back to the original width.
			return Array.from({ length: count }, (_, i) => ({ input: counted[1] + String(first + i + 1).padStart(width, '0'), shift: 0 }));
		}
	}
	return Array.from({ length: count }, (_, i) => {
		const position = k + i;
		return { input: source[position % k], shift: position - (position % k) };
	});
}
