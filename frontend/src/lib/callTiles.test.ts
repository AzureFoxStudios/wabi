import { describe, expect, test } from 'bun:test';
import { arrangeTiles, pickTile, pictureIn, ranksOf, type CallTile, type TileArrangement, type TileRoom } from './callTiles';

const cameras = (count: number): CallTile[] => Array.from({ length: count }, (_, i) => ({ id: `p${i}`, kind: 'camera', aspect: 16 / 9 }));
const people = (count: number): CallTile[] => Array.from({ length: count }, (_, i) => ({ id: `n${i}`, kind: 'person' }));
const screen = (id: string, aspect = 16 / 9): CallTile => ({ id, kind: 'screen', aspect });
const computer = { width: 1120, height: 630, gap: 8 }, upright = { width: 374, height: 600, gap: 6 }, onItsSide = { width: 780, height: 300, gap: 6 }, bar = { width: 900, height: 96, gap: 6 };

const calls: Record<string, CallTile[]> = {
	one: cameras(1), two: cameras(2), three: cameras(3), five: cameras(5), nine: cameras(9), many: cameras(25),
	screen: [...cameras(4), screen('s1')], screens: [...cameras(4), screen('s1', 1.6), screen('s2')],
	phone: cameras(5).map((tile, i) => (i === 1 ? { ...tile, aspect: 9 / 16 } : tile)),
	some: [...cameras(3), ...people(5)], few: [...cameras(1), ...people(20)], nobody: people(6)
};
const area = ({ width, height }: { width: number; height: number }) => width * height;
const tileOf = (arrangement: TileArrangement, id: string) => arrangement.tiles.find((tile) => tile.id === id)!;
const middle = ({ x, y, width, height }: { x: number; y: number; width: number; height: number }) => [x + width / 2, y + height / 2];
/** How far everybody but these went, as a part of the way across the room. */
function moved(before: TileArrangement, after: TileArrangement, but: string[] = []): number {
	const ways = after.tiles.filter(({ id }) => !but.includes(id) && tileOf(before, id)).map((tile) => {
		const [ax, ay] = middle(tileOf(before, tile.id)), [bx, by] = middle(tile);
		return Math.hypot(bx / after.room.width - ax / before.room.width, by / after.room.height - ay / before.room.height) / Math.SQRT2;
	});
	return ways.reduce((a, b) => a + b, 0) / Math.max(1, ways.length);
}

/** Nothing overlaps, nothing sticks out, and between the tiles there is the gap and nothing else. */
function fills({ room, tiles, more }: TileArrangement): void {
	const all = [...tiles, ...(more ? [more.rect] : [])];
	for (const { x, y, width, height } of all) {
		expect(Math.min(x, y)).toBeGreaterThanOrEqual(0);
		expect(x + width).toBeLessThanOrEqual(room.width + 1);
		expect(y + height).toBeLessThanOrEqual(room.height + 1);
		expect(Math.min(width, height)).toBeGreaterThan(10);
	}
	for (const [i, a] of all.entries()) for (const b of all.slice(i + 1)) {
		expect(a.x + a.width <= b.x || b.x + b.width <= a.x || a.y + a.height <= b.y || b.y + b.height <= a.y).toBe(true);
	}
	const left = Math.min(...all.map(({ x }) => x)), top = Math.min(...all.map(({ y }) => y));
	const wide = Math.max(...all.map(({ x, width }) => x + width)) - left, high = Math.max(...all.map(({ y, height }) => y + height)) - top;
	const withGaps = all.reduce((sum, { width, height }) => sum + (width + room.gap) * (height + room.gap), 0);
	expect(withGaps / ((wide + room.gap) * (high + room.gap))).toBeCloseTo(1, 2);
}

describe('the room is full', () => {
	for (const [roomName, room] of Object.entries({ computer, upright, onItsSide, bar })) for (const [name, tiles] of Object.entries(calls)) {
		test(`${name}, ${roomName}`, () => {
			let picked: string[] = [], now = arrangeTiles(tiles, picked, room);
			fills(now);
			for (const id of [tiles[0].id, tiles[tiles.length - 1].id, tiles[tiles.length >> 1].id, tiles[0].id, tiles[0].id]) {
				picked = pickTile(picked, id);
				now = arrangeTiles(tiles, picked, room, now);
				fills(now);
				expect(now.tiles.length + (now.more?.ids.length ?? 0)).toBe(tiles.length);
				for (const one of picked) expect(tileOf(now, one)).toBeDefined();
			}
		});
	}
	test('a room without room, and a call without people', () => {
		expect(arrangeTiles([], ['gone'], computer).tiles).toEqual([]);
		for (const room of [{ width: 0, height: 0 }, { width: 40, height: 30 }, { width: 3000, height: 20 }]) {
			const { tiles, more } = arrangeTiles(calls.nine, ['p1'], room);
			expect(tiles.length + (more?.ids.length ?? 0)).toBe(9);
			for (const { x, y, width, height } of tiles) expect([x, y, width, height].every(Number.isFinite)).toBe(true);
		}
	});
});

describe('a click', () => {
	test('puts one on top, the one before is second, and a click on the biggest takes it back', () => {
		let picked = pickTile([], 'a');
		picked = pickTile(picked, 'b');
		expect(picked).toEqual(['b', 'a']);
		expect(pickTile(picked, 'a')).toEqual(['a', 'b']);
		expect(pickTile(picked, 'b')).toEqual(['a']);
		expect(pickTile(pickTile(picked, 'c'), 'd')).toEqual(['d', 'c', 'b']);
	});
	test('shows the order in the sizes', () => {
		for (const room of [computer, upright, onItsSide]) for (const tiles of [calls.five, calls.nine]) {
			const one = arrangeTiles(tiles, ['p1'], room), three = arrangeTiles(tiles, ['p1', 'p3', 'p4'], room, one);
			const others = three.tiles.filter(({ rank }) => !rank);
			expect(area(tileOf(one, 'p1'))).toBeGreaterThan(area(room) * 0.35);
			expect(area(tileOf(three, 'p1'))).toBeGreaterThan(area(tileOf(three, 'p3')) * 1.15);
			expect(area(tileOf(three, 'p3'))).toBeGreaterThan(area(tileOf(three, 'p4')) * 1.1);
			for (const other of others) expect(area(tileOf(three, 'p4'))).toBeGreaterThan(area(other));
		}
	});
	test('taken back, everybody is where they were', () => {
		const seats = arrangeTiles(calls.nine, [], computer);
		let now = seats;
		for (const picked of [['p4'], ['p1', 'p4'], ['p4'], []]) now = arrangeTiles(calls.nine, picked, computer, now);
		expect(now).toEqual(seats);
	});
	test('on somebody in a full call moves the others by less than a quarter of the room', () => {
		for (const tiles of [calls.five, calls.nine, calls.many]) {
			const seats = arrangeTiles(tiles, [], computer);
			const ways = tiles.map(({ id }) => moved(seats, arrangeTiles(tiles, [id], computer, seats), [id]));
			expect(ways.reduce((a, b) => a + b, 0) / ways.length).toBeLessThan(0.25);
		}
	});
});

describe('the same in, the same out, and little in, little out', () => {
	test('twice the same', () => {
		const before = arrangeTiles(calls.screens, ['p2'], computer);
		expect(arrangeTiles(calls.screens, ['s1', 'p2'], computer, before)).toEqual(arrangeTiles(calls.screens, ['s1', 'p2'], computer, before));
	});
	test('a window that gets narrower bit by bit does not shake its tiles', () => {
		for (const tiles of [calls.five, calls.nine, calls.screen]) for (const picked of [[], ['p1']]) {
			let now = arrangeTiles(tiles, picked, computer), jumps = 0;
			for (let width = 1112; width > 700; width -= 8) {
				const next = arrangeTiles(tiles, picked, { ...computer, width }, now);
				if (moved(now, next) > 0.05) jumps++;
				now = next;
			}
			expect(jumps).toBeLessThanOrEqual(3);
		}
	});
	test('one more person moves hardly anybody while somebody is big', () => {
		const before = arrangeTiles(calls.nine, ['p4'], computer);
		expect(moved(before, arrangeTiles([...calls.nine, { id: 'new', kind: 'camera' }], ['p4'], computer, before))).toBeLessThan(0.15);
	});
});

describe('screens', () => {
	test('come to the top by themselves, but not past what somebody chose', () => {
		expect([...ranksOf(calls.screen, [])]).toEqual([['s1', 1]]);
		expect(ranksOf(calls.screen, ['p2']).get('s1')).toBe(2);
		expect([...ranksOf(calls.screens, []).values()]).toEqual([1, 1]);
	});
	test('are never cropped and get most of the room', () => {
		const shown = tileOf(arrangeTiles(calls.screen, [], computer), 's1'), picture = pictureIn(screen('s1'), shown);
		expect(picture.width / picture.height).toBeCloseTo(16 / 9, 5);
		expect(picture.width).toBeGreaterThan(computer.width * 0.7);
	});
	test('two of them are about as big as each other', () => {
		const both = arrangeTiles([...cameras(4), screen('s1'), screen('s2')], [], computer);
		const [a, b] = ['s1', 's2'].map((id) => area(pictureIn(screen(id), tileOf(both, id))));
		expect(Math.max(a, b) / Math.min(a, b)).toBeLessThan(1.35);
	});
});

/** How much of its height the tile leaves of a wide camera, before the tile stays empty at its edges. */
const seenOf = ({ tiles }: TileArrangement): number[] => tiles.map(({ width, height }) => Math.min(1, 16 / 9 / (width / height)));
/** Whether so many wide cameras fit in rows about as long as each other without a face being cut, large enough to see. A room that is too long gets shorter. */
function evenRows(count: number, { width, height, gap = 8 }: TileRoom): boolean {
	const shape = 16 / 9, long = Math.min(width, count * height * (shape / 0.7) + gap * (count - 1)), high = Math.min(height, (count * width) / (shape / 2) + gap * (count - 1));
	return Array.from({ length: count }, (_, i) => i + 1).some((rows) => [Math.floor(count / rows), Math.ceil(count / rows)].every((inRow) => {
		const w = (long + gap) / inRow - gap, h = (high + gap) / rows - gap;
		return w / h > shape / 2 && w / h < shape / 0.72 && w >= 80 && h >= 60;
	}));
}

describe('what is seen of a picture', () => {
	const camera: CallTile = { id: 'a', kind: 'camera', aspect: 16 / 9 }, held: CallTile = { id: 'b', kind: 'camera', aspect: 9 / 16 };
	test('a camera loses at most half of its width, one held upright at most a good third of its height', () => {
		expect(pictureIn(camera, { width: 160, height: 160 })).toEqual({ x: 0, y: 0, width: 160, height: 160 });
		const thin = pictureIn(camera, { width: 90, height: 160 });
		expect(thin.width / thin.height).toBeCloseTo(8 / 9, 5);
		const wide = pictureIn(held, { width: 320, height: 180 });
		expect(wide.width / wide.height).toBeCloseTo(9 / 16 / 0.62, 5);
		expect(wide.x).toBeGreaterThan(0);
	});
	test('a wide camera never loses so much of its height that hair and chin are gone, however flat its tile is', () => {
		const flat = pictureIn(camera, { width: 400, height: 75 });
		expect(16 / 9 / (flat.width / flat.height)).toBeCloseTo(0.7, 5);
		expect(flat.x).toBeGreaterThan(0);
	});
	test('four cameras on a phone on its side stand in one row: two flat ones above each other would lose hair and chin', () => {
		expect(seenOf(arrangeTiles(cameras(4), [], { width: 620, height: 158, gap: 8 })).every((seen) => seen > 0.95)).toBe(true);
	});
	test('while nobody is big every face is whole, wherever that can be done', () => {
		let could = 0;
		for (let width = 300; width <= 1700; width += 100) for (let height = 110; height <= 950; height += 60) for (let count = 2; count <= 9; count++) {
			const room = { width, height, gap: width < 600 ? 6 : 8 };
			if (!evenRows(count, room)) continue;
			could++;
			const least = Math.min(...seenOf(arrangeTiles(cameras(count), [], room)));
			if (least < 0.69) throw new Error(`${count} in ${width} by ${height}: of one only ${least.toFixed(2)} of its height is left`);
		}
		expect(could).toBeGreaterThan(900);
	});
	test('the same beside a shared screen nobody picked, but for a few rooms', () => {
		let all = 0, cut = 0;
		for (let width = 300; width <= 1700; width += 200) for (let height = 110; height <= 950; height += 120) for (let count = 1; count <= 8; count++) {
			const made = arrangeTiles([...cameras(count), screen('s')], [], { width, height, gap: width < 600 ? 6 : 8 });
			if (made.more) continue;
			all++;
			if (Math.min(...seenOf({ ...made, tiles: made.tiles.filter(({ id }) => id !== 's') })) < 0.69) cut++;
		}
		expect(all).toBeGreaterThan(400);
		expect(cut / all).toBeLessThan(0.02);
	});
	test('nothing is lost when somebody wants all of it', () => {
		const all = pictureIn({ ...camera, whole: true }, { width: 200, height: 200 });
		expect(all.width / all.height).toBeCloseTo(16 / 9, 5);
	});
});

test('who finds no room stands behind the last tile, and is never the one who was picked', () => {
	const { tiles, more } = arrangeTiles(calls.many, ['p24'], bar);
	expect(more!.ids.length).toBeGreaterThan(5);
	expect(more!.ids).not.toContain('p24');
	expect(tiles.some(({ id }) => id === 'p24')).toBe(true);
});
