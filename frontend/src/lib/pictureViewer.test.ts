import { expect, test } from 'bun:test';
import { PictureViewer } from './pictureViewer';

interface Picture { key: string; most: number; least: number }
const kindOf = ({ key }: Picture) => key.split(':')[1] as 'camera' | 'screen';
const CAMERA: Picture = { key: 'user-2:camera', most: 76_000, least: 0 };

/** A call over a line that carries `carries(now)` bytes a second. A voice takes 15 500 of them; a picture would like `most` and
 *  gets what the viewer allows, but not less than `least`. Everything goes one after the other, as over the connection to the
 *  server, which leaves out what the viewer says. */
function call(carries: (now: number) => number, ms: number, { pictures = [CAMERA], voices = 1, viewer = new PictureViewer(), before = (_now: number) => {} } = {}) {
	const line: { sent: number; bytes: number; key?: string }[] = [], purses = new Map(pictures.map(({ key }) => [key, 0]));
	const voice: { now: number; late: number }[] = [], picture: { now: number; bytes: number; key: string }[] = [];
	const said: { now: number; room: number | null; without: readonly string[] }[] = [{ now: 0, room: null, without: [] }];
	let credit = 0;
	for (let now = 0; now < ms; now += 20) {
		if (now % 40 === 0) for (let i = 0; i < voices; i++) line.push({ sent: now, bytes: 620 });
		const { room, without } = said.findLast((one) => one.now <= now - 100) ?? said[0]; // it takes a moment to get there
		const come = pictures.filter((one) => !without.includes(kindOf(one))), all = come.reduce((sum, { most }) => sum + most, 0);
		for (const { key } of pictures) if (room === 0 || !come.some((one) => one.key === key)) purses.set(key, 0);
		for (const { key, most, least } of come) {
			if (room !== 0) purses.set(key, purses.get(key)! + Math.max(least, Math.min(most, (room ?? Infinity) * most / all)) / 50);
			for (; purses.get(key)! >= 1_500; purses.set(key, purses.get(key)! - 1_500)) line.push({ sent: now, bytes: 1_500, key });
		}
		credit += carries(now) / 50;
		while (line.length && line[0].bytes <= credit) {
			const { sent, bytes, key } = line.shift()!;
			credit -= bytes;
			if (!key) { voice.push({ now, late: now - sent }); viewer.voice(bytes, now); }
			else { picture.push({ now, bytes, key }); viewer.piece(key, sent, bytes, now); }
		}
		if (!line.length) credit = 0; // what a line does not carry now it cannot carry later
		if (now % 200 === 0) {
			before(now);
			const room = viewer.look(now, line.reduce((sum, { bytes }) => sum + bytes, 0) * 1000 / Math.max(1, carries(now)));
			said.push({ now, room, without: viewer.offers ? viewer.without : [] });
		}
	}
	const between = <T extends { now: number }>(all: T[], from: number, to: number) => all.filter(({ now }) => now >= from && now < to);
	const seen = (from: number, to: number, kind?: string) => between(picture, from, to).filter(({ key }) => !kind || key.endsWith(kind));
	return {
		/** The share of the voice that came more than 300 ms late. */
		late(from: number, to = ms) { const all = between(voice, from, to); return all.filter((one) => one.late > 300).length / all.length; },
		/** Bytes a second of all pictures, or of one kind. */
		pictures(from: number, to = ms, kind?: string) { return seen(from, to, kind).reduce((sum, { bytes }) => sum + bytes, 0) * 1000 / (to - from); },
		/** The longest time without any, in ms. */
		without(from: number, to = ms) { const at = [from, ...seen(from, to).map(({ now }) => now), to]; return Math.max(...at.slice(1).map((now, i) => now - at[i])); },
		room: said.at(-1)!.room,
		/** Whether the others were ever told to stop. */
		stopped: said.some(({ room }) => room === 0)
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

/** A voice room: three others talk with their cameras on, and one of them shows a screen. Their pictures get a little smaller for
 *  a weak line, and what does not fit then is left out by the server for this person alone. */
const THREE: Picture[] = [2, 3, 4].map((user) => ({ key: `user-${user}:camera`, most: 84_000, least: 31_000 }));
const SCREEN: Picture = { key: 'user-2:screen', most: 154_000, least: 36_000 };
function room(carries: (now: number) => number, ms: number, before = (_viewer: PictureViewer, _now: number) => {}) {
	const viewer = new PictureViewer();
	viewer.stops = false;
	viewer.offers = [{ need: 3 * 31_000 + 36_000, without: [] }, { need: 36_000, without: ['camera'] }];
	return { viewer, ...call(carries, ms, { pictures: [...THREE, SCREEN], voices: 3, viewer, before: (now) => before(viewer, now) }) };
}

test('in a voice room a line without room for all pictures loses the cameras, and keeps the screen', () => {
	const seen = room((now) => now < 10_000 ? 600_000 : 110_000, 120_000);
	expect(seen.late(16_000)).toBeLessThan(0.05);
	expect(seen.pictures(16_000, 40_000, 'camera')).toBe(0);
	expect(seen.pictures(16_000, 120_000, 'screen')).toBeGreaterThan(25_000);
	expect(seen.stopped).toBe(false); // nobody else has to do without
});

test('with room for the voices alone every picture is left out but for a try now and then, and all come when the person says so', () => {
	const seen = room((now) => now < 10_000 || now > 600_000 ? 600_000 : 60_000, 700_000, (viewer, now) => { if (now === 650_000) viewer.comeBack(now); });
	expect(seen.late(20_000, 600_000)).toBeLessThan(0.03);
	expect(seen.pictures(20_000, 600_000)).toBeLessThan(1_000);
	expect(seen.without(20_000, 600_000)).toBeGreaterThan(200_000);
	expect(seen.pictures(600_000, 650_000)).toBe(0); // the next try is still minutes away
	expect(seen.pictures(660_000)).toBeGreaterThan(300_000);
	expect([seen.stopped, seen.viewer.without]).toEqual([false, []]);
});

test('while not even the voices have room as they are, no picture comes, unless the person wants to see one', () => {
	const viewer = new PictureViewer();
	viewer.stops = false;
	viewer.offers = [{ need: 31_000, without: [] }];
	const seen = call(() => 25_000, 90_000, { pictures: [THREE[0]], viewer, before: (now) => {
		viewer.noRoom = now < 50_000;
		if (now === 20_000) viewer.comeBack(now);
	} });
	expect(seen.pictures(1_000, 20_000)).toBe(0);
	expect(seen.pictures(20_000, 25_000)).toBeGreaterThan(5_000);
	expect(seen.pictures(32_000, 69_000)).toBe(0); // it was too much again
	expect(seen.pictures(70_000, 75_000)).toBeGreaterThan(5_000); // and by itself when the voices have had room for a while
});

test('voices without room for a moment only: soon after that all the pictures are back', () => {
	const seen = room(() => 700_000, 60_000, (viewer, now) => { viewer.noRoom = now >= 20_000 && now < 22_000; });
	expect(seen.pictures(20_400, 22_000)).toBe(0);
	expect(seen.without(20_000)).toBeLessThan(5_000);
	expect(seen.pictures(25_000)).toBeGreaterThan(300_000);
	expect(seen.pictures(35_000)).toBeGreaterThan(390_000);
});

test('a good line gets everything, however many people there are', () => {
	const seen = room(() => 700_000, 60_000);
	expect(seen.pictures(5_000)).toBeGreaterThan(390_000);
	expect([seen.room, seen.viewer.without]).toEqual([null, []]);
});
