import { describe, expect, test } from 'bun:test';
import { asNumbers, readCarries, readSource, readSpan, tidy } from './amount';

const NUMBERS: [string, number][] = [['4', 4], ['1', 1], ['12', 12], ['900', 900], ['1,500', 1500], ['12 000', 12_000], ['1,250,000', 1_250_000], ['two', 2], ['ten', 10], ['twenty-five', 25], ['a dozen', 12], ['a hundred', 100], ['two hundred and fifty', 250], ['3 thousand', 3000]];
/** Words with "a", "an", "per", "each", "every" and times in them, which are none. */
const THINGS = ['', 'coins', 'copper coins', 'pizza slices', 'extra guests', 'paper cups', 'human visitors', 'clean plates', 'peach trees', 'soda', 'data points', 'van loads', 'cups of tea', 'day passes', 'hourglasses', 'week-old loaves', 'CO2', 'reach', 'supper guests', 'of a kind', 'thunder-storms', 'per\u00e7ebes', 'teachers and parents'];
const TIMES: [string, string, number][] = [
	['every day', 'day', 1], ['a day', 'day', 1], ['per day', 'day', 1], ['each day', 'day', 1], ['/ day', 'day', 1], ['daily', 'day', 1], ['every 1 day', 'day', 1],
	['every month', 'month', 1], ['a month', 'month', 1], ['monthly', 'month', 1], ['an hour', 'h', 1], ['hourly', 'h', 1], ['every 3 days', 'day', 3], ['every three days', 'day', 3],
	['every two hours', 'h', 2], ['every 90 min', 'min', 90], ['every other day', 'day', 2], ['every second week', 'week', 2], ['every third round', 'round', 3], ['every 2nd day', 'day', 2], ['every half an hour', 'h', 0.5],
	['a boss fight', 'cycle', 1], ['every 2 boss fights', 'cycle', 2]
];
const OFTEN: [string, number][] = [['once', 1], ['twice', 2], ['three times', 3], ['4 times', 4], ['5x', 5], ['twelve times', 12]];
const units = (word: string) => (/^boss fights?$/i.test(word) ? ('cycle' as const) : readSpan(word)?.unit);
const source = (text: string) => {
	const { when: _when, ...said } = readSource(tidy(text), units);
	return said;
};

describe('how many, and how often', () => {
	test('every number of every thing in every stretch of time', () => {
		for (const [n, gives] of NUMBERS)
			for (const thing of THINGS) {
				const many = `${n} ${thing}`.trim();
				expect({ many, is: source(many) }).toEqual({ many, is: { gives } });
				for (const [time, unit, from] of TIMES) {
					const every = { from, to: from, unit };
					expect({ many, time, is: source(`${many} ${time}`) }).toEqual({ many, time, is: { gives, every } } as never);
					// "a hundred three times" could be a hundred and three.
					if (!/(?:hundred|thousand|fifty)$/.test(many)) for (const [often, times] of OFTEN) expect({ many, often, time, is: source(`${many} ${often} ${time}`) }).toEqual({ many, often, time, is: { gives, times, every } } as never);
				}
			}
	});
	test('the words of a time, for whoever has to tell what is wrong with it', () => {
		expect([readSource('5 every 30 min').when, readSource('5 coins monthly').when, readSource('5').when]).toEqual(['30 min', 'monthly', undefined]);
	});
	test('a time without a number, and a number of times', () => {
		for (const [time, unit, from] of TIMES) {
			const every = { from, to: from, unit };
			expect({ time, is: source(time) }).toEqual({ time, is: { every } } as never);
			for (const [often, times] of OFTEN) expect({ often, time, is: source(`${often} ${time}`) }).toEqual({ often, time, is: { times, every } } as never);
		}
		expect(source('1 every 1-3 min')).toEqual({ gives: 1, every: { from: 1, to: 3, unit: 'min' } });
	});
	test('the same numbers and things on a link', () => {
		for (const [n, amount] of NUMBERS)
			for (const thing of THINGS) {
				const text = `${n} ${thing}`.trim();
				const is = readCarries(tidy(text));
				// "one of a kind" is no chance, and neither is "12 of a kind".
				expect({ text, is }).toEqual({ text, is: { amount, ...(thing ? { thing } : {}) } });
			}
	});
	test('what is in quotes or braces is nobody\u2019s number', () => {
		expect(asNumbers('5 "1,500 or 2 000" {Plan 1 000} 3,000')).toBe('5 "1,500 or 2 000" {Plan 1 000} 3000');
		expect(tidy('"$5" $5 {A percent} 5 percent')).toBe('"$5" 5 $ {A percent} 5%');
	});
	test('numbers that only look like one', () => {
		for (const text of ['20 100 200 g', '1,50', '1,5000', 'v1,500', '1,500,00', '12 3456', '2 200 g bags', '2 100-page books', '20, 200']) expect({ text, is: asNumbers(text) }).toEqual({ text, is: text === '20 100 200 g' ? '20100 200 g' : text });
		expect([asNumbers('1,500-5,000'), asNumbers('20 000-50 000'), asNumbers('to 1 500.')]).toEqual(['1500-5000', '20000-50000', 'to 1500.']);
	});
	test('a line as long as a message is read at once', () => {
		const begin = performance.now();
		for (const text of ['a '.repeat(6000), 'every '.repeat(2000), '1 '.repeat(6000), '1,000 '.repeat(2000), 'ten thousand '.repeat(900), '{a} '.repeat(3000), '100 '.repeat(3000), '/'.repeat(12_000), '"'.repeat(12_000)]) {
			source(text);
			readCarries(tidy(text));
		}
		expect(performance.now() - begin).toBeLessThan(1500);
	});
});
