import { expect, test } from 'bun:test';
import { Allowance, shareOf, shareOfEach, stepFor, STEPS, weaknessOf, type PictureKind, type PictureStep } from './pictureBrake';

/** What a picture goes through while the room changes. */
function walk(kind: PictureKind, rooms: number[]) {
	let step: PictureStep | null = STEPS[kind][0];
	return rooms.map((room) => { step = stepFor(kind, room, step)?.step ?? null; return step; });
}
const words = (kind: PictureKind, rooms: number[]) => walk(kind, rooms).map((step) => weaknessOf(kind, step));

test('less and less room: smaller, then one now and then, then none, and all the way back', () => {
	const down = [100_000, 35_000, 14_000, 8_000, 3_000, 1_000];
	expect(words('camera', down)).toEqual([null, null, 'small', 'small', 'still', 'off']);
	expect(words('camera', [...down, ...down.toReversed().map((room) => room * 1.2)]).at(-1)).toBe(null);
	expect(words('screen', [200_000, 40_000, 20_000, 8_000, 4_000, 1_000])).toEqual([null, null, 'small', 'small', 'still', 'off']);
});

test('text on a shared screen stays readable: it moves less, but keeps its size', () => {
	expect(new Set(walk('screen', [200_000, 40_000, 20_000, 8_000, 4_000]).map((step) => step?.width))).toEqual(new Set([1280]));
});

test('at the edge between two sizes the picture does not go to and fro', () => {
	const edge = walk('camera', [28_000, 27_000, 28_000, 27_000, 28_000, 27_000]);
	expect(new Set(edge).size).toBe(1);
});

test('the encoder never gets more than the room it has', () => {
	for (const kind of ['camera', 'screen'] as const) for (let room = 5_000; room < 200_000; room += 1_000) {
		const { step, kilobits } = stepFor(kind, room)!;
		expect(kilobits * 1000 / 8 * 4 / 3 + step.fps * 300).toBeLessThanOrEqual(room + 100);
	}
});

test('a shared screen goes before the camera, which keeps a little', () => {
	const live: PictureKind[] = ['camera', 'screen'];
	expect(shareOf('screen', 40_000, live)).toBe(28_000);
	expect(shareOf('camera', 40_000, live)).toBe(12_000);
	expect(shareOf('camera', 300_000, live)).toBeGreaterThan(80_000);
	expect(shareOf('camera', 40_000, ['camera'])).toBe(40_000);
});

test('whoever cannot go so low takes it from the others, and together they stay within the room', () => {
	const leasts = [30_000, 110_000, 30_000];
	expect(shareOfEach(200_000, leasts)).toBe(45_000);
	expect(shareOfEach(600_000, leasts)).toBe(200_000);
	for (const room of [180_000, 240_000, 400_000]) expect(leasts.reduce((sum, least) => sum + Math.max(least, shareOfEach(room, leasts)), 0)).toBeCloseTo(room, 3);
});

test('a strained line gets less at once, a calm one more bit by bit, and after a step too far it waits longer', () => {
	const room = new Allowance(80_000, 1_500, 80_000, 1.25);
	let now = 0;
	const look = (ms: number, strain: 0 | 1 | 2) => { for (const end = now + ms; now < end; now += 500) room.look(now, strain, strain ? 40_000 : undefined); return room.value; };
	expect(look(500, 1)).toBe(80_000); // once is nothing
	expect(look(500, 1)).toBe(36_000); // 90 % of what gets through
	const before = room.value;
	expect(look(3_500, 0)).toBe(before);
	const more = look(1_000, 0);
	expect(more).toBeGreaterThan(before);
	look(1_500, 2);
	const again = room.value;
	expect(again).toBeLessThan(more);
	expect(look(6_000, 0)).toBe(again);
	expect(look(60_000, 0)).toBe(80_000);
});
