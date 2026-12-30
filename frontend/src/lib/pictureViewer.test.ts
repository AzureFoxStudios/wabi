import { expect, test } from 'bun:test';
import { PictureViewer } from './pictureViewer';

/** A call over a line that carries `carries(now)` bytes a second. A voice takes 15 500 of them; a camera would like
 *  76 000 and gets what the viewer allows. Everything goes one after the other, as over the connection to the server. */
function call(carries: (now: number) => number, ms: number) {
	const viewer = new PictureViewer(), line: { sent: number; bytes: number; voice: boolean }[] = [];
	const voice: { now: number; late: number }[] = [], picture: { now: number; bytes: number }[] = [];
	let said: { now: number; room: number | null }[] = [{ now: 0, room: null }], credit = 0, purse = 0;
	for (let now = 0; now < ms; now += 20) {
		if (now % 40 === 0) line.push({ sent: now, bytes: 620, voice: true });
		const room = said.findLast((one) => one.now <= now - 100)?.room ?? Infinity; // it takes a moment to get there
		purse = room ? purse + Math.min(76_000, room) / 50 : 0;
		for (; purse >= 1_500; purse -= 1_500) line.push({ sent: now, bytes: 1_500, voice: false });
		credit += carries(now) / 50;
		while (line.length && line[0].bytes <= credit) {
			const { sent, bytes, ...one } = line.shift()!;
			credit -= bytes;
			if (one.voice) { voice.push({ now, late: now - sent }); viewer.voice(bytes, now); }
			else { picture.push({ now, bytes }); viewer.piece('user-2:camera', sent, bytes, now); }
		}
		if (!line.length) credit = 0; // what a line does not carry now it cannot carry later
		if (now % 200 === 0) said = [...said, { now, room: viewer.look(now, line.reduce((sum, { bytes }) => sum + bytes, 0) * 1000 / Math.max(1, carries(now))) }];
	}
	const between = <T extends { now: number }>(all: T[], from: number, to: number) => all.filter(({ now }) => now >= from && now < to);
	return {
		/** The share of the voice that came more than 300 ms late. */
		late(from: number, to = ms) { const all = between(voice, from, to); return all.filter((one) => one.late > 300).length / all.length; },
		pictures(from: number, to = ms) { return between(picture, from, to).reduce((sum, { bytes }) => sum + bytes, 0) * 1000 / (to - from); },
		/** The longest time without any, in ms. */
		without(from: number, to = ms) { const at = [from, ...between(picture, from, to).map(({ now }) => now), to]; return Math.max(...at.slice(1).map((now, i) => now - at[i])); },
		room: said.at(-1)!.room
	};
}
const GOOD = 200_000;

test('a line that suddenly carries less has the voice on time again within seconds, and still a picture', () => {
	const seen = call((now) => now < 10_000 ? GOOD : 30_000, 120_000);
	expect(seen.late(14_000)).toBeLessThan(0.05);
	expect(seen.pictures(14_000)).toBeGreaterThan(6_000);
});

test('when there is room for the voice alone, the pictures stay away, and come back with the line', () => {
	const seen = call((now) => now < 10_000 || now > 200_000 ? GOOD : 17_000, 400_000);
	// What was on its way when the line got weak still has to come through, in the little room beside the voice. That takes half a minute.
	expect(seen.late(50_000, 200_000)).toBeLessThan(0.05);
	expect(seen.without(16_000, 200_000)).toBeGreaterThan(60_000);
	expect(seen.without(200_000)).toBeLessThan(125_000);
	expect(seen.room).toBe(null);
});

test('a line that was dead for a moment is not a weak one', () => {
	const seen = call((now) => now > 10_000 && now < 12_500 ? 0 : GOOD, 40_000);
	expect(seen.without(12_500)).toBeLessThan(5_000);
	expect(seen.room).toBe(null);
});

/** Somebody's pictures come in, `late(ms)` behind the time they need on a quiet line; their clock is an hour ahead. */
function watch(viewer: PictureViewer, from: number, ms: number, late: (now: number) => number, line: (now: number) => number | null, bytes = 2_000) {
	const said: (number | null)[] = [];
	for (let now = from; now < from + ms; now += 50) {
		if (!viewer.holding) viewer.piece('user-2:camera', now - late(now) - 80 + 3_600_000, bytes, now);
		if (now % 500 === 0) said.push(viewer.look(now, line(now)));
	}
	return said;
}

test('pictures that come as fast as they are sent need no limit', () => {
	expect(new Set(watch(new PictureViewer(), 0, 20_000, () => 20, () => 10))).toEqual(new Set([null]));
});

test('when this line is the weak one the pictures stop until it is free, and then less may come', () => {
	const viewer = new PictureViewer();
	watch(viewer, 0, 5_000, () => 0, () => 0);
	const said = watch(viewer, 5_000, 4_000, (now) => (now - 5_000) / 2, (now) => (now - 5_000) / 2);
	expect(said).toContain(0);
	expect(viewer.holding).toBe(true);
	const after = watch(viewer, 9_000, 3_000, () => 0, () => 0).filter(Boolean) as number[];
	expect(after.length).toBeGreaterThan(0);
	expect(after[0]).toBeLessThan(40_000); // 40 kB a second came in when it was too much
});

test('what was still on its way when the pictures stopped says nothing about those that come later', () => {
	const viewer = new PictureViewer();
	watch(viewer, 0, 5_000, () => 0, () => 0);
	watch(viewer, 5_000, 1_000, () => 900, () => 900);
	expect(viewer.holding).toBe(true);
	viewer.piece('user-2:camera', 6_000 - 900 - 80 + 3_600_000, 2_000, 6_000);
	const said = watch(viewer, 6_000, 10_000, () => 0, () => 150), goesOn = said.findIndex((room) => room !== 0);
	expect(goesOn).toBeGreaterThan(0);
	expect(said.slice(goesOn)).not.toContain(0);
});

test('when the line of whoever sends is the weak one, asking for less would not help', () => {
	const viewer = new PictureViewer();
	watch(viewer, 0, 5_000, () => 0, () => 0);
	expect(new Set(watch(viewer, 5_000, 10_000, () => 900, () => 10))).toEqual(new Set([null]));
});

test('a line that is late for another reason does not keep the pictures away forever', () => {
	const viewer = new PictureViewer();
	watch(viewer, 0, 5_000, () => 0, () => 0);
	const said = watch(viewer, 5_000, 12_000, () => 900, () => 900);
	const stopped = said.indexOf(0), goesOn = said.findIndex((room, i) => i > stopped && room !== 0);
	expect(stopped).toBeGreaterThanOrEqual(0);
	expect(goesOn - stopped).toBeLessThanOrEqual(17); // 8 s
});
