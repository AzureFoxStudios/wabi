import { expect, test } from 'bun:test';
import { PictureViewer } from './pictureViewer';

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
