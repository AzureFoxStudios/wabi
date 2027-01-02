/** What this person does with the pictures of a call: who sits where, who is big, and what stays of it. */
import { describe, expect, test } from 'bun:test';
import { arrangeTiles, type CallTile, type PlacedTile, type TileArrangement } from './callTiles';
import {
	applyPick, applySame, applyTrade, applyWhole, arrangeCall, aspectOf, canTrade, emptyMemory, neighbourOf, remember, scaleArrangement, seated, tilePlace, tradePlaces,
	GONE_MS, type TileMemory
} from './callTileOrder';

const camera = (id: string): CallTile => ({ id, kind: 'camera', aspect: 16 / 9 }), person = (id: string): CallTile => ({ id, kind: 'person' });
const cameras = (count: number) => Array.from({ length: count }, (_, i) => camera(`p${i}`)), people = (count: number) => Array.from({ length: count }, (_, i) => person(`n${i}`));
const room = { width: 1120, height: 630, gap: 8 };
const at = (made: TileArrangement, id: string) => { const { x, y, width, height } = made.tiles.find((tile) => tile.id === id)!; return { x, y, width, height }; };
const area = (made: TileArrangement, id: string) => at(made, id).width * at(made, id).height;
const overlap = (a: PlacedTile, b: PlacedTile) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

describe('who sits where', () => {
	test('who came first sits first, and this person last', () => {
		const first = remember(emptyMemory(), [camera('local'), camera('a'), person('b')], 0);
		expect(first.order).toEqual(['a', 'b', 'local']);
		expect(remember(first, [camera('c'), camera('local'), camera('a'), person('b')], 1).order).toEqual(['a', 'b', 'c', 'local']);
		expect(seated([camera('new'), camera('local'), camera('a')], first.order).map(({ id }) => id)).toEqual(['a', 'local', 'new']);
	});

	test('the same people again change nothing at all', () => {
		const memory = remember(emptyMemory(), cameras(3), 0);
		expect(remember(memory, cameras(3).reverse(), 90_000)).toBe(memory);
	});

	test('whoever leaves for less than a minute gets their seat and their pick back; after that they are new', () => {
		const all = [...cameras(4), camera('local')], without = all.filter(({ id }) => id !== 'p1');
		const picked = applyWhole(applyPick(applyPick(remember(emptyMemory(), all, 0), 'p1'), 'p3'), 'p1');
		const left = remember(picked, without, 1_000);
		expect([left.picked, left.whole]).toEqual([['p3'], []]);
		const back = remember(left, all, 1_000 + GONE_MS);
		expect([back.picked, back.whole, back.order]).toEqual([['p3', 'p1'], ['p1'], ['p0', 'p1', 'p2', 'p3', 'local']]);
		const late = remember(left, all, 1_001 + GONE_MS);
		expect([late.picked, late.whole, late.order]).toEqual([['p3'], [], ['p0', 'p2', 'p3', 'p1', 'local']]);
	});

	test('what was clicked meanwhile stays in front of somebody who comes back', () => {
		const all = cameras(4), left = remember(applyPick(remember(emptyMemory(), all, 0), 'p1'), all.slice(2), 10);
		expect(remember(applyPick(left, 'p3'), all, 20).picked).toEqual(['p3', 'p1']);
		expect(remember(applySame(left), all, 20).picked).toEqual([]);
		// Three are big by now: nobody is pushed away by somebody who comes back.
		const full = ['p2', 'p3', 'p0'].reduce(applyPick, remember(left, all.filter(({ id }) => id !== 'p1'), 15));
		expect(remember(full, all, 20).picked).toEqual(['p0', 'p3', 'p2']);
	});

	test('a camera that goes off and on keeps its seat and its pick; the first picture of somebody takes the last seat', () => {
		const on = applyPick(remember(emptyMemory(), [camera('a'), camera('b'), person('c'), camera('d'), camera('local')], 0), 'b');
		const off = remember(on, [camera('a'), person('b'), person('c'), camera('d'), camera('local')], 1_000);
		expect([off.order, off.picked]).toEqual([on.order, ['b']]);
		expect(remember(off, [camera('a'), camera('b'), person('c'), camera('d'), camera('local')], 30_000).order).toEqual(on.order);
		expect(remember(on, [camera('a'), camera('b'), camera('c'), camera('d'), camera('local')], 1_000).order).toEqual(['a', 'b', 'd', 'c', 'local']);
	});

	test('the picture that fills the room is gone with whoever is in it', () => {
		const memory: TileMemory = { ...remember(emptyMemory(), cameras(3), 0), filled: 'p1' };
		expect(remember(memory, cameras(3), 1).filled).toBe('p1');
		expect(remember(memory, cameras(1), 1).filled).toBeNull();
	});
});

describe('where they are then', () => {
	test('with a hundred listeners all cameras are in sight, and "+n" says everybody else', () => {
		const tiles = [...cameras(4), ...people(100)];
		for (const small of [room, { width: 280, height: 360, gap: 6 }, { width: 740, height: 260, gap: 8 }]) for (const pick of ['p1', 'n99', null]) {
			const memory = remember(emptyMemory(), tiles, 0), made = arrangeCall(tiles, pick ? applyPick(memory, pick) : memory, small);
			const ids = made.tiles.map(({ id }) => id);
			for (const { id } of [...cameras(4), ...(pick ? [{ id: pick }] : [])]) expect(ids).toContain(id);
			expect([...ids, ...(made.more?.ids ?? [])].sort()).toEqual(tiles.map(({ id }) => id).sort());
			expect(new Set(ids).size).toBe(ids.length);
			for (const { id, width, height } of made.tiles) expect([id, width >= 44 && height >= 36 && width * height >= 72 * 56 * 0.7]).toEqual([id, true]);
			for (const tile of [...made.tiles, ...(made.more ? [{ ...made.more.rect, id: '+', rank: 0 }] : [])]) expect([tile.x >= 0, tile.y >= 0, tile.x + tile.width <= small.width, tile.y + tile.height <= small.height]).toEqual([true, true, true, true]);
		}
		expect(arrangeCall(tiles, emptyMemory(), { width: 280, height: 360, gap: 6 }).more!.ids.length).toBeGreaterThan(50);
	});

	test('it is fast enough for a click: four cameras and a hundred listeners, and twenty-five cameras', () => {
		for (const tiles of [[...cameras(4), ...people(100)], cameras(25)]) for (const picked of [[], ['p1'], ['p2', 'p1', 'p0']]) {
			const memory = { ...remember(emptyMemory(), tiles, 0), picked };
			arrangeCall(tiles, memory, room);
			const start = performance.now();
			arrangeCall(tiles, memory, room);
			const took = performance.now() - start;
			console.log(`    ${tiles.length} in the call, ${picked.length} picked: ${took.toFixed(1)} ms`);
			expect(took).toBeLessThan(400);
		}
	});

	test('while the window changes, what there is grows along and nobody overlaps', () => {
		const tiles = cameras(25), made = arrangeCall(tiles, { ...emptyMemory(), picked: ['p7'] }, room);
		for (const size of [{ width: 700, height: 630 }, { width: 1900, height: 400 }, { width: 301, height: 299 }]) {
			const scaled = scaleArrangement(made, size);
			expect(scaled.room).toEqual({ ...size, gap: 8 });
			scaled.tiles.forEach((tile, i) => {
				expect([tile.x >= 0, tile.y >= 0, tile.x + tile.width <= size.width + 1, tile.y + tile.height <= size.height + 1]).toEqual([true, true, true, true]);
				for (const other of scaled.tiles.slice(i + 1)) expect(overlap(tile, other)).toBe(false);
			});
		}
		expect(scaleArrangement(made, room)).toEqual(made);
	});
});

describe('two trade places', () => {
	const trade = (tiles: CallTile[], memory: TileMemory, a: string, b: string) => {
		const before = arrangeCall(tiles, memory, room), [one, two] = [a, b].map((id) => tiles.find((tile) => tile.id === id)!);
		expect(canTrade(one, two, memory.picked)).toBe(true);
		const next = applyTrade(memory, one, two);
		return { before, next, after: arrangeCall(tiles, next, room, tradePlaces(before, a, b)) };
	};

	test('all the same size: both sit where the other one was, and nobody else moves', () => {
		const tiles = cameras(6), { before, after } = trade(tiles, remember(emptyMemory(), tiles, 0), 'p0', 'p4');
		expect([at(after, 'p0'), at(after, 'p4')]).toEqual([at(before, 'p4'), at(before, 'p0')]);
		for (const id of ['p1', 'p2', 'p3', 'p5']) expect(at(after, id)).toEqual(at(before, id));
	});

	test('with the biggest one: the other one is the biggest then', () => {
		const tiles = cameras(5), { before, next, after } = trade(tiles, applyPick(remember(emptyMemory(), tiles, 0), 'p2'), 'p2', 'p0');
		expect(next.picked).toEqual(['p0']);
		expect(area(after, 'p0')).toBe(area(before, 'p2'));
		expect(area(after, 'p2')).toBeLessThan(area(before, 'p2'));
	});

	test('somebody without a picture sits behind all pictures, so they and a camera only trade when one of the two is picked', () => {
		const tiles = [...cameras(3), person('n0')], memory = remember(emptyMemory(), tiles, 0);
		expect(canTrade(tiles[0], tiles[3], [])).toBe(false);
		expect(canTrade(tiles[0], tiles[0], ['p0'])).toBe(false);
		// Somebody else is big: it would change nothing at all.
		expect(canTrade(tiles[0], tiles[3], ['p1'])).toBe(false);
		expect(applyTrade(applyPick(memory, 'p1'), tiles[0], tiles[3])).toEqual(applyPick(memory, 'p1'));
		expect(trade(tiles, applyPick(memory, 'p0'), 'p0', 'n0').next).toMatchObject({ picked: ['n0'], order: memory.order });
	});
});

describe('taken back', () => {
	/** They come one after the other, as in a real call: first without a picture, then with one. */
	const call = (count: number, size: { width: number; height: number; gap: number }) => {
		const place = tilePlace();
		let memory = emptyMemory(), tiles: CallTile[] = [], now = 0;
		const show = (next = tiles) => { tiles = next; memory = remember(memory, tiles, now += 1000); return place.arrange(tiles, memory, size); };
		show([camera('local')]);
		for (let i = 0; i < count; i++) { show([...tiles, person(`p${i}`)]); show([...tiles.slice(0, -1), camera(`p${i}`)]); }
		return {
			place, show, get tiles() { return tiles; },
			pick: (id: string) => { memory = applyPick(memory, id); return show(); },
			same: () => { memory = applySame(memory); return show(); },
			trade: (a: string, b: string) => {
				const [one, two] = [a, b].map((id) => tiles.find((tile) => tile.id === id)!);
				place.trade(one, two);
				memory = applyTrade(memory, one, two);
				return show();
			}
		};
	};

	test('everybody sits again where they sat before the first click, however they came in', () => {
		for (const size of [room, { width: 1248, height: 560, gap: 8 }, { width: 358, height: 600, gap: 6 }, { width: 724, height: 250, gap: 8 }]) for (let count = 1; count < 9; count++) {
			const one = call(count, size), plain = one.show();
			for (const { id } of plain.tiles) {
				expect(one.pick(id)).not.toEqual(plain);
				expect(one.pick(id)).toEqual(plain);
				one.pick(id); one.pick('p0');
				expect(one.same()).toEqual(plain);
			}
		}
	});

	test('whoever traded places meanwhile sits where the other one sat', () => {
		const one = call(5, { width: 1248, height: 560, gap: 8 }), plain = one.show();
		one.pick('p1');
		one.trade('p1', 'p3');
		expect(one.same()).toEqual(tradePlaces(plain, 'p1', 'p3'));
		// Another trade while nobody is big, and back.
		expect(one.trade('p1', 'p3')).toEqual(plain);
		one.pick('p4');
		expect(one.pick('p4')).toEqual(plain);
	});

	test('somebody new has a place too, and nobody is there twice', () => {
		const one = call(4, room);
		one.pick('p1');
		one.show([...one.tiles, camera('late')]);
		const back = one.same();
		expect(back.tiles.map(({ id }) => id).sort()).toEqual(['late', 'local', 'p0', 'p1', 'p2', 'p3']);
		for (const [i, tile] of back.tiles.entries()) for (const other of back.tiles.slice(i + 1)) expect(overlap(tile, other)).toBe(false);
	});

	test('somebody who stood behind "+n" was picked and traded: everybody is there once', () => {
		const one = call(2, { width: 280, height: 360, gap: 6 }), many = people(40);
		const plain = one.show([...one.tiles, ...many]), hidden = plain.more!.ids.at(-1)!;
		one.pick(hidden);
		const seen = plain.tiles.find(({ id }) => id.startsWith('n'))!.id;
		const traded = one.pick(seen).tiles.some(({ id }) => id === hidden) ? one.trade(hidden, seen) : one.same();
		for (const made of [traded, one.same()]) expect([...made.tiles.map(({ id }) => id), ...(made.more?.ids ?? [])].sort()).toEqual(one.tiles.map(({ id }) => id).sort());
	});
});

describe('the keys', () => {
	test('an arrow goes to whoever is next in that direction, and not further', () => {
		const { tiles } = arrangeTiles(cameras(4), [], room), corner = tiles.find(({ x, y }) => x === 0 && y === 0)!;
		const right = tiles.find(({ x, y }) => x > 0 && y === 0)!, below = tiles.find(({ x, y }) => x === 0 && y > 0)!;
		expect([neighbourOf(tiles, corner.id, 1, 0), neighbourOf(tiles, corner.id, 0, 1)]).toEqual([right.id, below.id]);
		expect([neighbourOf(tiles, corner.id, -1, 0), neighbourOf(tiles, corner.id, 0, -1), neighbourOf(tiles, 'nobody', 1, 0)]).toEqual([null, null, null]);
	});
});

test('a weaker line changes how many points a picture has, hardly its shape: nobody moves for that', () => {
	expect(aspectOf(1280, 720)).toBe(16 / 9);
	expect(aspectOf(320, 178, 16 / 9)).toBe(16 / 9);
	expect(aspectOf(720, 1280, 16 / 9)).toBe(720 / 1280);
	expect(aspectOf(0, 0, 4 / 3)).toBe(4 / 3);
});
