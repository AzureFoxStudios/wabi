import { describe, expect, test } from 'bun:test';
import { arrangeTiles, type CallTile } from './callTiles';
import {
	applyFill, applyPick, applySame, applySwap, applyWhole, arrangeCall, emptyMemory, loadMemory, neighbourOf,
	rememberGone, saveMemory, scaleArrangement, seated, swapSeats, tilesThatFit, waitsForDouble, GONE_MS
} from './callTileOrder';

const cameras = (count: number): CallTile[] => Array.from({ length: count }, (_, i) => ({ id: `p${i}`, kind: 'camera', aspect: 16 / 9 }));
const people = (count: number): CallTile[] => Array.from({ length: count }, (_, i) => ({ id: `n${i}`, kind: 'person' }));
const room = { width: 1120, height: 630, gap: 8 };
const store = () => {
	const data = new Map<string, string>();
	return {
		getItem: (key: string) => data.get(key) ?? null,
		setItem: (key: string, value: string) => { data.set(key, value); },
		removeItem: (key: string) => { data.delete(key); }
	};
};

describe('picks and their keeping', () => {
	test('a click, a second, and the biggest taken back', () => {
		let memory = emptyMemory();
		memory = applyPick(memory, 'p1');
		expect(memory.picked).toEqual(['p1']);
		memory = applyPick(memory, 'p2');
		expect(memory.picked).toEqual(['p2', 'p1']);
		memory = applyPick(memory, 'p2');
		expect(memory.picked).toEqual(['p1']);
		memory = applySame(memory);
		expect(memory.picked).toEqual([]);
	});
	test('what this person chose stays on this device for that call', () => {
		const held = store();
		let memory = applyPick(emptyMemory(), 'p1');
		memory = applyWhole(memory, 'p1');
		memory = applyFill(memory, 'p2');
		saveMemory('call-a', memory, held);
		expect(loadMemory('call-a', held)).toEqual(memory);
		expect(loadMemory('call-b', held)).toEqual(emptyMemory());
		expect(JSON.stringify(loadMemory('call-a', held))).not.toMatch(/Mira|Jun/);
	});
	test('somebody who left takes their pick with them, and gets it back within a minute', () => {
		let memory = applyPick(applyPick(emptyMemory(), 'p2'), 'p1');
		memory = rememberGone(memory, ['p0', 'p2'], 1_000);
		expect(memory.picked).toEqual(['p2']);
		memory = rememberGone(memory, ['p0', 'p1', 'p2'], 1_000 + GONE_MS - 1);
		expect(memory.picked).toEqual(['p1', 'p2']);
		memory = rememberGone(memory, ['p0', 'p2'], 2_000);
		memory = rememberGone(memory, ['p0', 'p1', 'p2'], 2_000 + GONE_MS + 1);
		expect(memory.picked).toEqual(['p2']);
	});
});

describe('who is in +n', () => {
	test('cameras stay, people without a picture wait behind the last tile', () => {
		const tiles = [...cameras(4), ...people(100)];
		const fit = tilesThatFit(tiles, [], { width: 280, height: 360, gap: 6 });
		expect(fit.tiles.filter((tile) => tile.kind === 'camera')).toHaveLength(4);
		expect(fit.hidden.length).toBeGreaterThan(50);
		expect(fit.hidden.every((id) => id.startsWith('n'))).toBe(true);
		const shown = arrangeCall(tiles, emptyMemory(), { width: 280, height: 360, gap: 6 });
		expect(shown.arrangement.tiles.filter((tile) => tile.id.startsWith('p'))).toHaveLength(4);
		expect(shown.hidden.length).toBeGreaterThan(0);
		expect(shown.hidden.every((id) => !shown.arrangement.tiles.some((tile) => tile.id === id))).toBe(true);
	});
	test('somebody picked is never behind +n', () => {
		const tiles = [...cameras(4), ...people(40)];
		const memory = applyPick(emptyMemory(), 'n39');
		const shown = arrangeCall(tiles, memory, { width: 280, height: 200, gap: 6 });
		expect(shown.hidden).not.toContain('n39');
		expect(shown.arrangement.tiles.some((tile) => tile.id === 'n39')).toBe(true);
	});
});

describe('keys to the neighbour', () => {
	test('arrows go to the tile in that direction', () => {
		const placed = arrangeTiles(cameras(4), [], room).tiles;
		const first = placed[0];
		const right = neighbourOf(placed, first.id, 1, 0);
		const down = neighbourOf(placed, first.id, 0, 1);
		expect(right).toBeTruthy();
		expect(down).toBeTruthy();
		expect(right).not.toBe(first.id);
		expect(neighbourOf(placed, first.id, -1, 0)).toBeNull();
	});
});

describe('a swap and the seats', () => {
	test('two pictures trade places, and a pick follows the picture', () => {
		const ids = ['p0', 'p1', 'p2'];
		expect(swapSeats(ids, 'p0', 'p2', ids)).toEqual(['p2', 'p1', 'p0']);
		const memory = applySwap(applyPick(emptyMemory(), 'p0'), 'p0', 'p2', ids);
		expect(memory.order).toEqual(['p2', 'p1', 'p0']);
		expect(memory.picked).toEqual(['p2']);
		expect(seated(cameras(3), memory.order).map((tile) => tile.id)).toEqual(['p2', 'p1', 'p0']);
	});
});

describe('double-click and filling', () => {
	test('a mouse waits, a finger does not', () => {
		expect(waitsForDouble('mouse')).toBe(true);
		expect(waitsForDouble('touch')).toBe(false);
		expect(waitsForDouble('pen')).toBe(false);
	});
	test('fill is its own state, and the same picture again goes back', () => {
		let memory = applyFill(emptyMemory(), 'p1');
		expect(memory.filled).toBe('p1');
		memory = applyFill(memory, 'p1');
		expect(memory.filled).toBeNull();
	});
});

describe('the room while it changes', () => {
	test('an old arrangement scales with the room', () => {
		const before = arrangeTiles(cameras(4), [], room);
		const next = scaleArrangement(before, { ...room, width: 560, height: 315 });
		expect(next.room.width).toBe(560);
		expect(next.tiles).toHaveLength(4);
		expect(next.tiles[0].width).toBeLessThan(before.tiles[0].width);
	});
	test('four cameras and a hundred listeners, and twenty-five cameras, stay cheap enough', () => {
		const start = performance.now();
		arrangeCall([...cameras(4), ...people(100)], emptyMemory(), room);
		arrangeCall(cameras(25), emptyMemory(), room);
		expect(performance.now() - start).toBeLessThan(800);
	});
});
