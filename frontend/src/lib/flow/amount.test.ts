import { describe, expect, test } from 'bun:test';
import { asNumbers, percent, readCarries, readSource, readSpan, tidy, unclear } from './amount';

const NUMBERS: [string, number][] = [['4', 4], ['1', 1], ['12', 12], ['900', 900], ['1,500', 1500], ['12 000', 12_000], ['1,250,000', 1_250_000], ['two', 2], ['ten', 10], ['twenty-five', 25], ['a dozen', 12], ['a hundred', 100], ['two hundred and fifty', 250], ['3 thousand', 3000]];
/** Words with "a", "an", "per", "each", "every" and times in them, which are none. */
const THINGS = ['', 'coins', 'copper coins', 'pizza slices', 'extra guests', 'paper cups', 'human visitors', 'clean plates', 'peach trees', 'soda', 'data points', 'van loads', 'cups of tea', 'day passes', 'hourglasses', 'week-old loaves', 'CO2', 'reach', 'supper guests', 'of a kind', 'thunder-storms', 'per\u00e7ebes', 'teachers and parents'];
const TIMES: [string, string, number][] = [
	['every day', 'day', 1], ['a day', 'day', 1], ['per day', 'day', 1], ['each day', 'day', 1], ['/ day', 'day', 1], ['daily', 'day', 1], ['every 1 day', 'day', 1],
	['every month', 'month', 1], ['a month', 'month', 1], ['monthly', 'month', 1], ['an hour', 'h', 1], ['hourly', 'h', 1], ['every 3 days', 'day', 3], ['every three days', 'day', 3],
	['every two hours', 'h', 2], ['every 90 min', 'min', 90], ['every other day', 'day', 2], ['every second week', 'week', 2], ['every third round', 'round', 3], ['every 2nd day', 'day', 2], ['every half an hour', 'h', 0.5],
	['every quarter of an hour', 'h', 0.25], ['every quarter of a day', 'day', 0.25], ['everyday', 'day', 1],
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
	test('games and kitchens', () => {
		const link = (text: string) => readCarries(tidy(text));
		expect([link('500g flour'), link('5kg'), link('3x swords'), link('3 x swords'), link('Arrows x5'), link('Arrows x 5')]).toEqual([
			{ amount: 500, thing: 'g flour' }, { amount: 5, thing: 'kg' }, { amount: 3, thing: 'swords' }, { amount: 3, thing: 'swords' }, { amount: 5, thing: 'Arrows' }, { amount: 5, thing: 'Arrows' }
		]);
		expect([source('5kg every day'), source('2l a day')]).toEqual([{ gives: 5, every: { from: 1, to: 1, unit: 'day' } }, { gives: 2, every: { from: 1, to: 1, unit: 'day' } }]);
	});
	test('shares, however they are said', () => {
		for (const [text, share] of [['40%', 40], ['40 percent', 40], ['ten percent', 10], ['fifty per cent', 50], ['half', 50], ['a half', 50], ['one third', 100 / 3], ['two thirds', 200 / 3], ['a quarter', 25], ['three quarters of them', 75], ['one in ten', 10], ['2 out of 5', 40], ['1/8', 12.5], ['12.125%', 12.125]] as const) {
			const is = readCarries(tidy(text));
			expect({ text, is: { ...is, share: Math.round((is.share as number) * 1e6) } }).toEqual({ text, is: { share: Math.round(share * 1e6) } });
			expect({ text, is: Math.round((percent(tidy(text)) as number) * 1e6) }).toEqual({ text, is: Math.round(share * 1e6) });
			expect({ text, is: unclear(text) }).toEqual({ text, is: undefined });
		}
	});
	test('what nobody can know is asked about, and never goes by in silence', () => {
		for (const text of ['2 a night', '3 a shift', '1 a fortnight', '5 every night', '3 nightly', '900 every payday', '5 / visit', '1 a day at noon', '5 days', '3 every night per week', 'one and a half a day', '2 and a half a day', '5 every third of an hour', '5 a day or', '1 an', '2 every full moon', '5 per guest'])
			expect({ text, wrong: source(text).wrong }).toEqual({ text, wrong: 'time' });
		for (const text of ['a couple of guests an hour', 'a few', 'a lot of guests a day', 'a half dozen a day', 'several a day', 'guests', '10 once', '5 times', '5 20 a day', '5 coins x2 a day', '5 coins and 3 gems a day', '3 coins two gems', '1-3 a day', 'up to 5 a day', '~5 a day'])
			expect({ text, wrong: !!source(text).wrong }).toEqual({ text, wrong: true });
		for (const text of ['5 20', '5 coins 3 gems', '5 coins x2', 'max 5', 'about five coins', '1 in {Sides}', '3 in 0', 'half a coin', 'two thirds coins', 'a few coins', 'some coins', 'several', '2 200 g bags', '5coins', '5 every day', '5 daily', '2 a night', '5 {coins', '5 {A} b', '% milk', '5 percent points 3'])
			expect({ text, wrong: !!readCarries(tidy(text), units).wrong }).toEqual({ text, wrong: true });
		for (const text of ['33,3%', '0,5', '1.000 coins', '12.500.000', '5,10 euros']) expect({ text, unclear: !!unclear(text) }).toEqual({ text, unclear: true });
		for (const text of ['1,500', '1.5 h', '12.5%', '5, 10', '"0,5"', 'v1.000', '20 coins, first 5']) expect({ text, unclear: unclear(text) }).toEqual({ text, unclear: undefined });
	});
	test('what is in quotes or braces is nobody\u2019s number', () => {
		expect(asNumbers('5 "1,500 or 2 000" {Plan 1 000} 3,000')).toBe('5 "1,500 or 2 000" {Plan 1 000} 3000');
		expect(tidy('"$5" $5 {A percent} 5 percent')).toBe('"$5" 5 $ {A percent} 5%');
	});
	test('numbers that only look like one', () => {
		for (const text of ['1,50', '1,5000', 'v1,500', '1,500,00', '12 3456', '2 200 g bags', '1 500 ml bottle', '2 100-page books', '20, 200']) expect({ text, is: asNumbers(text) }).toEqual({ text, is: text });
		// With nothing behind the measure, or with noughts, it is one number.
		expect([asNumbers('2 500 g'), asNumbers('12 000 l water'), asNumbers('50 000 l'), asNumbers('1 200 500 g flour')]).toEqual(['2500 g', '12000 l water', '50000 l', '1200500 g flour']);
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
