import { expect, test } from 'bun:test';
import { PieceDelay, VoicesOnTheirWay } from './pieceDelay';

/** Somebody's words, 25 pieces a second by a clock of their own. `late`: how long a piece waits somewhere. */
function words(all: VoicesOnTheirWay, who: string, { from = 0, to, late, clock = 7_654_321 }: { from?: number; to: number; late: (sent: number) => number; clock?: number }) {
	return Array.from({ length: (to - from) / 40 }, (_, i) => from + i * 40).map((sent) => ({ came: sent + 300 + late(sent), run: () => all.came(who, clock + sent, sent + 300 + late(sent)) }));
}
/** Everything in the order it came. What `late` says every 200 ms, `free` being whether nothing waits on the own line. */
function listen(all: VoicesOnTheirWay, pieces: { came: number; run: () => void }[], ms: number, free: (now: number) => boolean) {
	const said: (number | null)[] = [], rest = pieces.toSorted((a, b) => a.came - b.came);
	for (let now = 0; now < ms; now += 200) {
		while (rest.length && rest[0].came <= now) rest.shift()!.run();
		all.look(now, free(now));
		said.push(all.late(now));
	}
	return (from: number, to: number) => said.slice(from / 200, to / 200);
}

test('words that wait somewhere are late by what they waited, whatever the clock of whoever says them shows', () => {
	const all = new VoicesOnTheirWay();
	const said = listen(all, words(all, 'ben', { to: 20_000, late: (sent) => sent < 5_000 ? 0 : sent < 10_000 ? 900 : 0 }), 20_000, () => true);
	expect(Math.max(...said(1_000, 5_000).map(Number))).toBeLessThan(20);
	expect(Math.min(...said(7_000, 10_000).map(Number))).toBeWithin(880, 921);
	expect(Math.max(...said(12_000, 20_000).map(Number))).toBeLessThan(20);
});

test('it is about whoever comes latest, and about nobody who says nothing', () => {
	const all = new VoicesOnTheirWay();
	const pieces = [...words(all, 'ben', { to: 30_000, late: () => 0 }), ...words(all, 'cat', { to: 10_000, late: (sent) => sent < 2_000 ? 0 : 700, clock: 12 })];
	const said = listen(all, pieces, 30_000, () => true);
	expect(Number(said(5_000, 5_200)[0])).toBeWithin(680, 721);
	expect(Math.max(...said(15_000, 30_000).map(Number))).toBeLessThan(20);
	expect(listen(new VoicesOnTheirWay(), [], 1_000, () => true)(0, 1_000)).toEqual([null, null, null, null, null]);
});

test('while the own line is full nobody knows what is usual for somebody new', () => {
	const all = new VoicesOnTheirWay();
	const said = listen(all, words(all, 'ben', { to: 10_000, late: (sent) => sent < 5_000 ? 2_000 : 0 }), 10_000, (now) => now > 6_000);
	expect(new Set(said(0, 6_000))).toEqual(new Set([null]));
	expect(Number(said(8_000, 8_200)[0])).toBeLessThan(20);
});

test('two clocks that do not run at the same speed are no delay, and one short wait is none either', () => {
	const delay = new PieceDelay();
	let worst = 0;
	for (let sent = 0; sent < 3_600_000; sent += 40) {
		delay.came(sent * 0.9999, sent + 100 + (sent % 800 ? 0 : 300)); // theirs loses a third of a second in an hour
		if (sent % 200 === 160) worst = Math.max(worst, delay.look() ?? 0);
	}
	expect(worst).toBeLessThan(10);
});

test('after a stop the way may be longer, but not by more than it is given', () => {
	const after = (longer: number, slower?: number) => {
		const delay = new PieceDelay();
		for (let sent = 0; sent < 2_000; sent += 40) delay.came(sent, sent + 100);
		delay.look();
		delay.forget(2_100, 500, slower);
		delay.came(2_300, 2_400 + 900); // was on its way already: it says nothing
		expect(delay.look()).toBeNull();
		delay.came(4_000, 4_100 + longer);
		return delay.look()!;
	};
	expect(after(400)).toBeWithin(395, 401);
	expect(after(400, 1_000)).toBeLessThan(5);
	expect(after(1_600, 1_000)).toBeWithin(590, 601);
});
