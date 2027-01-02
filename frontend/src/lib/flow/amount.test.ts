import { describe, expect, test } from 'bun:test';
import { asNumbers, percent, readCarries, readSource, readSpan, tidy, unclear } from './amount';

const NUMBERS: [string, number][] = [['4', 4], ['1', 1], ['12', 12], ['900', 900], ['1,500', 1500], ['12 000', 12_000], ['1,250,000', 1_250_000], ['two', 2], ['ten', 10], ['a dozen', 12], ['2 dozen', 24]];
/** Names with "a", "an", "per", "each", "every" and times inside a word of theirs. */
const THINGS = ['', 'coins', 'copper coins', 'pizza slices', 'extra guests', 'paper cups', 'human visitors', 'clean plates', 'peach trees', 'soda', 'data points', 'van loads', 'cups of tea', 'day passes', 'hourglasses', 'week-old loaves', 'CO2', 'reach', 'supper guests', 'thunder-storms', 'per\u00e7ebes', 'cook\u2019s hats', 'monedas', '\u0e40\u0e2b\u0e23\u0e35\u0e22\u0e0d', '\u{1fa99}', '"of a kind, 5 each"'];
const TIMES: [string, string, number][] = [
	['every day', 'day', 1], ['a day', 'day', 1], ['per day', 'day', 1], ['each day', 'day', 1], ['/ day', 'day', 1], ['daily', 'day', 1], ['every 1 day', 'day', 1],
	['every month', 'month', 1], ['a month', 'month', 1], ['monthly', 'month', 1], ['an hour', 'h', 1], ['hourly', 'h', 1], ['every 3 days', 'day', 3], ['every three days', 'day', 3],
	['every two hours', 'h', 2], ['every 90 min', 'min', 90], ['every other day', 'day', 2], ['every second week', 'week', 2], ['every third day', 'day', 3], ['every 2nd day', 'day', 2], ['every half an hour', 'h', 0.5],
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
					for (const [often, times] of OFTEN) expect({ many, often, time, is: source(`${many} ${often} ${time}`) }).toEqual({ many, often, time, is: { gives, times, every } } as never);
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
				expect({ text, is }).toEqual({ text, is: { amount, ...(thing ? { thing: thing.replaceAll('"', '') } : {}) } });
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
		for (const [text, share] of [['40%', 40], ['40 percent', 40], ['one in ten', 10], ['2 out of 5', 40], ['1 in every 4', 25], ['1/8', 12.5], ['12.125%', 12.125]] as const) {
			const is = readCarries(tidy(text));
			expect({ text, is: { ...is, share: Math.round((is.share as number) * 1e6) } }).toEqual({ text, is: { share: Math.round(share * 1e6) } });
			expect({ text, is: Math.round((percent(tidy(text)) as number) * 1e6) }).toEqual({ text, is: Math.round(share * 1e6) });
			expect({ text, is: unclear(text) }).toEqual({ text, is: undefined });
		}
	});
	test('what nobody can know is asked about, and never goes by in silence', () => {
		// A name in front of it or not, on a link or out of a source.
		const more = ['a night', 'a shift', 'a fortnight', 'every night', 'nightly', 'every payday', '/ visit', 'per guest', 'every full moon', 'or', 'an', 'or less', 'or so', 'max', 'at least', 'left', 'total', 'in total', 'altogether', 'one time', 'twice', 'x2', 'and a half', 'and 3 gems', '3 gems', 'and one gem', 'two gems', 'each', 'extra each', 'bi-weekly', '(monthly)', '(small)', '-> Garden', '+2', '- 2', '*2', '...', '\u00bd', '\u0e55', '1/2 full',
			'except Sundays', 'on Friday', 'not always', 'for a year', 'while open', 'if open', 'thousand', 'million', 'k', 'mio', 'leftovers', 'today', 'occasionally', 'mil', 'mensuales', '\u0e1e\u0e31\u0e19', '\u0e25\u0e49\u0e32\u0e19\u0e1a\u0e32\u0e17', 'M gold', 'hundred', 'dozens', '20 a day', 'al d\u00eda', 'cada semana', '\u0e15\u0e48\u0e2d\u0e27\u0e31\u0e19', '{coins', 'days', 'min'];
		for (const what of more)
			for (const text of [`5 ${what}`, `5 coins ${what}`]) {
				if (text === '5 (small)') continue;
				expect({ text, wrong: !!source(text).wrong, gives: source(text).gives }).toEqual({ text, wrong: true, gives: 5 });
				expect({ text, wrong: !!readCarries(tidy(text), units).wrong }).toEqual({ text, wrong: true });
			}
		for (const text of ['a couple of guests', 'a few', 'a lot of guests', 'a half dozen', 'several', 'some coins', 'half', 'half a coin', 'two thirds', 'a third', 'one fifth', 'a bit', 'little', 'leftovers', 'twenty coins', 'the rest', 'unlimited', 'free', 'nothing', 'none', '1M gold', '2k', '1e6 coins', '\u0e55 coins', '\u00bd coin', '-5', '+5', '~5', '>5', '5-10', '5..10', '5+', '5coins', 'max 5', 'up to 5', '1 in {Sides}', '3 in 0', '% milk', '5 {A} b', '2 200 g bags']) {
			expect({ text, wrong: !!source(text).wrong }).toEqual({ text, wrong: true });
			expect({ text, wrong: !!readCarries(tidy(text), units).wrong }).toEqual({ text, wrong: true });
		}
		// Behind a number these are things like any other.
		for (const text of ['5 \u{1f44d}\u{1f3fd}', '20 \u{1f469}\u{1f3fd}\u200d\u{1f373}', '5 \u{1f1f9}\u{1f1ed} flags', '3 parts', '2 pairs', '2 bits', '1 share', '1 visit', '5 little fish']) expect({ text, wrong: readCarries(text).wrong ?? source(text).wrong }).toEqual({ text, wrong: undefined });
		// Every round is every day on some maps, but nobody said so here.
		for (const text of ['5 every day', '5 daily', '5 a night']) expect({ text, wrong: !!readCarries(tidy(text), units).wrong }).toEqual({ text, wrong: true });
		for (const text of ['about 5', 'only 5']) expect([text, readSource(text).wrong, !!readSource(text, units, true).wrong]).toEqual([text, undefined, true]);
		for (const text of ['33,3%', '0,5', '1.000 coins', '1.500', '12.500.000', '5,10 euros']) expect({ text, unclear: !!unclear(text) }).toEqual({ text, unclear: true });
		for (const text of ['1,500', '1.5 h', '0.125 h', '12.5%', '33.333%', '5, 10', '"0,5"', 'v1.000', '20 coins, first 5']) expect({ text, unclear: unclear(text) }).toEqual({ text, unclear: undefined });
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
		for (const text of ['a '.repeat(6000), 'every '.repeat(2000), '1 '.repeat(6000), '1,000 '.repeat(2000), 'ten dozen '.repeat(1100), '5 x '.repeat(3000), 'a-'.repeat(6000), '{a} '.repeat(3000), '100 '.repeat(3000), '/'.repeat(12_000), '"'.repeat(12_000)]) {
			source(text);
			readCarries(tidy(text));
		}
		expect(performance.now() - begin).toBeLessThan(1500);
	});
});
