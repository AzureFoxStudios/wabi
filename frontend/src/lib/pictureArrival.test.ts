import { expect, test } from 'bun:test';
import { PictureArrival } from './pictureArrival';

/** Pieces of a picture, 20 a second, as long as nothing is overdue. The other end answers each `trip(sent)` ms later, or never.
 *  `talks`: its voice goes on. When they went out, and when one had to wait. */
function call(ms: number, trip: (sent: number) => number, arrival = new PictureArrival(), from = 0, talks = false) {
	const went: number[] = [], waited: number[] = [], answers: { at: number; sent: number }[] = [];
	for (let now = from; now < from + ms; now += 50) {
		for (const { sent } of answers.filter(({ at }) => at > now - 50 && at <= now)) arrival.came(sent, now);
		if (talks) arrival.knows();
		if (arrival.overdue(now)) { waited.push(now); continue; }
		arrival.went(now);
		went.push(now);
		answers.push({ at: now + trip(now), sent: now });
	}
	const between = (all: number[]) => (a: number, b: number) => all.filter((at) => at >= a && at < b).length;
	return { went: between(went), waited: between(waited), arrival };
}
const known = () => { const arrival = new PictureArrival(); arrival.knows(); return arrival; };

test('when nothing is said to have come for half a second, no more goes out until it has', () => {
	const { went, waited } = call(12_000, (sent) => sent < 5_000 ? 200 : Math.max(200, 8_000 - sent), known());
	expect(waited(0, 5_000)).toBe(0);
	expect(went(5_700, 8_000)).toBe(0);
	expect(went(8_200, 12_000)).toBeGreaterThan(70);
});

test('a lost packet now and then costs hardly a picture, on a line around half the world', () => {
	const { waited } = call(60_000, (sent) => sent % 2_000 < 300 ? 750 - sent % 2_000 : 400, known());
	expect(waited(0, 60_000)).toBeLessThan(60); // of 1,200
});

test('a way that is longer from now on is soon the usual one', () => {
	const { waited } = call(60_000, (sent) => sent < 5_000 ? 100 : 700, known());
	expect(waited(5_000, 8_000)).toBeGreaterThan(5);
	expect(waited(20_000, 60_000)).toBe(0);
});

test('an app that never says it, or that cannot say it any more, holds nothing up for long', () => {
	expect(call(60_000, () => Infinity).waited(0, 60_000)).toBe(0);
	const { went, waited } = call(60_000, () => Infinity, known());
	expect(went(0, 1_000)).toBeGreaterThan(15);
	expect(waited(1_100, 8_000)).toBeGreaterThan(130);
	expect(waited(8_100, 60_000)).toBe(0);
	expect(call(60_000, () => Infinity, known(), 0, true).waited(8_100, 60_000)).toBe(0); // its voice says nothing new
	const later = call(60_000, (sent) => sent < 20_000 || sent > 50_000 ? Infinity : 200, known(), 0, true);
	expect([later.waited(20_300, 50_000), later.waited(50_000, 60_000) > 100]).toEqual([0, true]); // until it says it once
});

test('whoever begins anew at the other end is not held up by what the one before never got', () => {
	const { arrival } = call(6_000, (sent) => sent < 5_000 ? 100 : Infinity, known());
	expect(arrival.overdue(6_000)).toBeGreaterThan(0);
	arrival.forget();
	arrival.knows();
	expect(call(5_000, () => 100, arrival, 6_000).waited(6_000, 11_000)).toBe(0);
});
