import { expect, test } from 'bun:test';
import { asUsual, beginners, daysOf, HALF, isEmpty, markedIn, momentOfHalf, mostIn, offersByNumber, offersOf, packed, painted, pressed, spanOf, unpacked, usualWeek, type Span } from './hours';

const at = (day: number, hour: number, minute = 0) => new Date(2027, 0, day, hour, minute).getTime();
const NOW = at(3, 10, 10);
const week = spanOf(NOW, 0, 7);
const nobody = (span: Span) => Array<boolean>(span.halves).fill(false);
/** Free from one hour to another of a day in January. */
const free = (span: Span, ...times: [day: number, from: number, to: number][]) =>
	times.reduce((all, [day, from, to]) => painted(all, [{ from: (at(day, from) - span.firstMillis) / HALF, to: (at(day, to) - span.firstMillis) / HALF }], true), nobody(span));
/** The distance to UTC that makes it this hour for somebody when it is `here` in the test. */
const offsetFor = (here: number, hour: number) => hour * 60 - Math.round(here / 60_000) % 1440;

test('a week begins today, in the clock of whoever asks', () => {
	expect(week).toEqual({ firstMillis: at(3, 0), halves: 336 });
	expect(spanOf(NOW, 7, 7).firstMillis).toBe(at(10, 0));
	expect(spanOf(NOW, 0, 14).halves).toBe(672);
});

test('a day has fields, and what is over cannot be marked', () => {
	const days = daysOf(week, NOW);
	expect(days.map((day) => new Date(day.at).getDate())).toEqual([3, 4, 5, 6, 7, 8, 9]);
	const [today, tomorrow] = days;
	expect(isEmpty(today.parts.night)).toBe(true);
	// Half past ten is the next half hour.
	expect(momentOfHalf(week, today.parts.morning.from)).toBe(at(3, 10, 30));
	expect([tomorrow.parts.evening.from, tomorrow.parts.evening.to].map((half) => momentOfHalf(week, half))).toEqual([at(4, 18), at(5, 0)]);
	expect(momentOfHalf(week, tomorrow.hours[20].from)).toBe(at(4, 20));
	expect(tomorrow.hours[20].to - tomorrow.hours[20].from).toBe(2);
});

test("somebody else's week is cut by my days", () => {
	const days = daysOf({ firstMillis: at(4, 15), halves: 48 }, NOW);
	expect(days.length).toBe(2);
	expect(isEmpty(days[0].parts.morning)).toBe(true);
	expect(days[0].parts.afternoon.to - days[0].parts.afternoon.from).toBe(6);
	expect(isEmpty(days[1].parts.evening)).toBe(true);
	// Nepal's hours begin on the quarter: only whole half hours count.
	const quarter = daysOf({ firstMillis: at(4, 0, 15), halves: 48 }, NOW)[0].hours[20];
	expect(quarter.to - quarter.from).toBe(1);
});

test('a tap fills a field and the next one empties it; a word on top makes the week alike', () => {
	const evenings = daysOf(week, NOW).map((day) => day.parts.evening);
	const some = painted(nobody(week), [{ from: evenings[1].from + 4, to: evenings[1].to }], true);
	expect(markedIn(some, evenings[1])).toBe('some');
	const all = pressed(some, [evenings[1]]);
	expect(markedIn(all, evenings[1])).toBe('all');
	expect(markedIn(pressed(all, [evenings[1]]), evenings[1])).toBe('none');
	const whole = pressed(all, evenings);
	expect(evenings.every((evening) => markedIn(whole, evening) === 'all')).toBe(true);
	expect(pressed(whole, evenings).some(Boolean)).toBe(false);
	// A field that is over does not stand in the way.
	expect(pressed(whole, [...evenings, { from: 9, to: 9 }]).some(Boolean)).toBe(false);
});

test('an hour fits only where somebody can for all of it', () => {
	const counts = beginners([free(week, [4, 20, 22]), free(week, [4, 21, 22])], week, 2);
	const half = (hour: number, minute = 0) => (at(4, hour, minute) - week.firstMillis) / HALF;
	expect([half(20), half(21), half(21, 30)].map((one) => counts[one])).toEqual([1, 2, 0]);
	expect(mostIn(counts, { from: half(18), to: half(24) })).toBe(2);
	expect(mostIn(counts, { from: 5, to: 5 })).toBe(0);
});

test('most people first, then the ones nobody gets up for, then the soonest', () => {
	const midnight = offsetFor(at(5, 20), 23);
	const here = offsetFor(at(5, 20), 20);
	const people = [
		{ userId: 1, free: free(week, [4, 20, 22], [5, 20, 21], [6, 20, 21]), utcOffsetMinutes: here },
		{ userId: 2, free: free(week, [4, 20, 22], [5, 20, 21], [6, 20, 21]), utcOffsetMinutes: here },
		{ userId: 3, free: free(week, [5, 20, 21], [6, 20, 21], [7, 9, 10]), utcOffsetMinutes: midnight }
	];
	const offers = offersOf(people, week, 60, NOW);
	expect(offers.map((offer) => [momentOfHalf(week, offer.first), momentOfHalf(week, offer.last), offer.howMany, offer.awkwardFor])).toEqual([
		[at(5, 20), at(5, 20), 3, [3]], [at(6, 20), at(6, 20), 3, [3]], [at(4, 20), at(4, 21), 2, []]
	]);
	expect(offers[2].userIds).toEqual([1, 2]);
	// What has begun is no offer.
	expect(offersOf(people, week, 60, at(5, 20, 1)).map((offer) => offer.howMany)).toEqual([3]);
	expect(offersOf(people, week, 90, NOW).map((offer) => offer.howMany)).toEqual([2]);
});

test('without names there are still hours', () => {
	const counts = beginners([free(week, [4, 20, 22]), free(week, [4, 20, 22])], week, 2);
	expect(offersByNumber(counts, week, 60, NOW)).toEqual([{ first: 88, last: 90, howMany: 2, userIds: [], awkwardFor: [] }]);
});

test('it travels small and comes back the same', () => {
	const mine = free(week, [3, 11, 12], [9, 18, 24]);
	expect(packed(mine).length).toBe(56);
	expect(unpacked(packed(mine), week.halves)).toEqual(mine);
	expect(unpacked('not one of ours!', 3)).toEqual([false, false, false]);
});

test('the next time it is marked as the last time', () => {
	const mine = free(week, [3, 9, 11], [4, 18, 24], [9, 8, 12]);
	const known = usualWeek(mine, week, null);
	const next = spanOf(NOW, 7, 7);
	expect(asUsual(known, next, NOW)).toEqual(free(next, [10, 9, 11], [11, 18, 24], [16, 8, 12]));
	// What is over today stays empty.
	expect(asUsual(known, week, NOW).filter(Boolean).length).toBe(mine.filter(Boolean).length - 3);
	expect(asUsual(null, week, NOW).some(Boolean)).toBe(false);
	// Two days asked about change only those two.
	const two = spanOf(NOW, 0, 2);
	expect(asUsual(usualWeek(nobody(two), two, known), next, NOW)).toEqual(free(next, [16, 8, 12]));
});
