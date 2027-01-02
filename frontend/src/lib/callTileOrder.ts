/**
 * What this person does with the pictures of a call, around the arithmetic in callTiles.ts: who is picked, who sits
 * where, who traded places, and who stands behind "+3". No browser and no clock in here, and no names: only the ids
 * of tiles (`callTileId` in callRenderModel.ts). callTilePicks.ts keeps it.
 */
import { arrangeTiles, pickTile, PICKED_AT_MOST, type CallTile, type PlacedTile, type TileArrangement, type TileRoom } from './callTiles';

/** Whoever is back within a minute lost their line and did not leave. */
export const GONE_MS = 60_000;
/** So long a click of the mouse waits for a second one. */
export const DOUBLE_MS = 200;
/** With more than this the arithmetic is too slow for every step of a window that is being resized. */
export const MANY = 12;
export const STILL_MS = 150;

export interface TileMemory {
	/** What this person clicked, the last one first. */
	picked: string[];
	/** Everybody's seat: who came first sits first, this person last, until two trade places. Whoever left keeps it for a minute. */
	order: string[];
	/** Cameras of which all is shown. */
	whole: string[];
	/** The one picture that fills the room. */
	filled: string | null;
	/** What somebody had who is not here any more. */
	gone: Record<string, { at: number; pick?: number; whole?: boolean }>;
	/** When somebody's picture went away, and 0 while it is there. Nobody is in here who never had one. */
	lit: Record<string, number>;
}

export const emptyMemory = (): TileMemory => ({ picked: [], order: [], whole: [], filled: null, gone: {}, lit: {} });

const OWN = 'local';
const isPerson = ({ kind }: Pick<CallTile, 'kind'>): boolean => kind === 'person';

/**
 * Who is here now. Whoever leaves takes their pick along and gets it back within a minute, and so long their seat is kept.
 * A new picture takes the last seat before one's own, so that the others hardly move; also the picture of somebody
 * who sat here without one. The same object comes back when nothing changed.
 */
export function remember(memory: TileMemory, tiles: readonly Pick<CallTile, 'id' | 'kind'>[], now: number): TileMemory {
	const here = new Set(tiles.map(({ id }) => id)), fresh = (at: number) => now - at <= GONE_MS;
	const gone: TileMemory['gone'] = {};
	for (const id of memory.order) {
		const pick = memory.picked.indexOf(id), was = memory.gone[id];
		if (was ? fresh(was.at) : !here.has(id)) gone[id] = was ?? { at: now, ...(pick < 0 ? {} : { pick }), ...(memory.whole.includes(id) ? { whole: true } : {}) };
	}
	const order = memory.order.filter((id) => here.has(id) ? !memory.gone[id] || gone[id] : gone[id]);
	const lit = Object.fromEntries(Object.entries(memory.lit).map(([id, at]): [string, number] => [id, here.has(id) ? at : at || now]).filter(([, at]) => !at || fresh(at)));
	for (const tile of tiles) {
		const { id } = tile, seat = order.indexOf(id), newPicture = !isPerson(tile) && lit[id] === undefined;
		if (newPicture && seat >= 0) order.splice(seat, 1);
		if (newPicture || seat < 0) order.splice(id !== OWN && order[order.length - 1] === OWN ? order.length - 1 : order.length, 0, id);
		if (!isPerson(tile)) lit[id] = 0;
		else if (lit[id] === 0) lit[id] = now;
	}

	const picked = memory.picked.filter((id) => here.has(id)), whole = memory.whole.filter((id) => here.has(id));
	for (const [id, was] of Object.entries(gone).filter(([id]) => here.has(id)).sort(([, a], [, b]) => (a.pick ?? 9) - (b.pick ?? 9))) {
		if (was.pick !== undefined && picked.length < PICKED_AT_MOST) picked.splice(Math.min(was.pick, picked.length), 0, id);
		if (was.whole) whole.push(id);
		delete gone[id];
	}
	const next: TileMemory = { picked, order, whole, filled: memory.filled !== null && here.has(memory.filled) ? memory.filled : null, gone, lit };
	return JSON.stringify(next) === JSON.stringify(memory) ? memory : next;
}

/** By their seats. Whoever has none yet comes last. */
export function seated<T extends Pick<CallTile, 'id'>>(tiles: readonly T[], order: readonly string[]): T[] {
	const seats = new Map(order.map((id, seat) => [id, seat])), seatOf = ({ id }: T) => seats.get(id) ?? order.length;
	return [...tiles].sort((a, b) => seatOf(a) - seatOf(b));
}

/** Stands for everybody without a picture who would not even be looked at. */
const REST = '\u0000rest';

/**
 * Where everybody is. All cameras and screens go into the arithmetic, but of people without a picture only as many as
 * there can be room for: with a hundred of them it would take seconds. The others stand behind "+n".
 */
export function arrangeCall(tiles: readonly CallTile[], memory: TileMemory, room: TileRoom, before?: TileArrangement | null): TileArrangement {
	const seats = seated(tiles, memory.order).map((tile) => (memory.whole.includes(tile.id) ? { ...tile, whole: true } : tile));
	const gap = room.gap ?? 8, people = seats.filter(isPerson), pictures = seats.length - people.length;
	let places = Math.max(1, Math.floor((room.width * room.height) / ((72 + gap) * (56 + gap))) - pictures);
	const over = people.length > places ? new Set(people.filter(({ id }) => !memory.picked.includes(id) && places-- <= 0).map(({ id }) => id)) : new Set<string>();
	if (over.size < 2) return arrangeTiles(seats, memory.picked, room, before);

	const was = before?.more ? { ...before, tiles: [...before.tiles, { id: REST, rank: 0, ...before.more.rect }] } : before;
	const made = arrangeTiles([...seats.filter(({ id }) => !over.has(id)), { id: REST, kind: 'person' }], memory.picked, room, was);
	const rest = made.tiles.find(({ id }) => id === REST);
	const rect = made.more?.rect ?? { x: rest!.x, y: rest!.y, width: rest!.width, height: rest!.height };
	return {
		...made,
		tiles: made.tiles.filter(({ id }) => id !== REST),
		more: { ids: [...(made.more?.ids ?? []).filter((id) => id !== REST), ...over], rect }
	};
}

/** The same arrangement in a room of another size, until it is calculated again. */
export function scaleArrangement(before: TileArrangement, room: TileRoom): TileArrangement {
	const gap = room.gap ?? before.room.gap, sx = (room.width + gap) / (before.room.width + before.room.gap), sy = (room.height + gap) / (before.room.height + before.room.gap);
	const scale = <T extends { x: number; y: number; width: number; height: number }>(rect: T): T => {
		const x = Math.round(rect.x * sx), y = Math.round(rect.y * sy);
		return {
			...rect, x, y,
			width: Math.max(0, Math.round((rect.x + rect.width + before.room.gap) * sx) - gap - x),
			height: Math.max(0, Math.round((rect.y + rect.height + before.room.gap) * sy) - gap - y)
		};
	};
	return { room: { width: room.width, height: room.height, gap }, tiles: before.tiles.map(scale), more: before.more && { ids: before.more.ids, rect: scale(before.more.rect) } };
}

/** Whoever is next in that direction: a short way there, and not far to the side. */
export function neighbourOf(tiles: readonly PlacedTile[], id: string, dx: number, dy: number): string | null {
	const middle = ({ x, y, width, height }: PlacedTile) => [x + width / 2, y + height / 2], from = tiles.find((tile) => tile.id === id);
	if (!from) return null;
	const [x, y] = middle(from);
	let best: { id: string; cost: number } | null = null;
	for (const tile of tiles) {
		const [tx, ty] = middle(tile), along = (tx - x) * dx + (ty - y) * dy, aside = Math.abs((tx - x) * dy) + Math.abs((ty - y) * dx);
		if (tile.id !== id && along > 4 && (!best || along + aside * 2 < best.cost)) best = { id: tile.id, cost: along + aside * 2 };
	}
	return best?.id ?? null;
}

/** A pick of somebody who is gone must not come back in front of what was clicked since. */
const behind = (gone: TileMemory['gone']): TileMemory['gone'] => Object.fromEntries(Object.entries(gone).map(([id, was]) => [id, was.pick === undefined ? was : { ...was, pick: 9 }]));

export const applyPick = (memory: TileMemory, id: string): TileMemory => ({ ...memory, picked: pickTile(memory.picked, id), filled: null, gone: behind(memory.gone) });

/** All the same size again, also for whoever comes back. */
export const applySame = (memory: TileMemory): TileMemory => ({
	...memory, picked: [], filled: null,
	gone: Object.fromEntries(Object.entries(memory.gone).map(([id, { pick: _pick, ...was }]) => [id, was]))
});

export const applyWhole = (memory: TileMemory, id: string): TileMemory =>
	({ ...memory, whole: memory.whole.includes(id) ? memory.whole.filter((one) => one !== id) : [...memory.whole, id] });

const other = (a: string, b: string) => (id: string) => (id === a ? b : id === b ? a : id);

/** While nobody is big, people without a picture sit behind all pictures: one of them and a camera cannot change seats. */
export const canTrade = (a: CallTile, b: CallTile, arrangement: TileArrangement): boolean =>
	a.id !== b.id && (isPerson(a) === isPerson(b) || arrangement.tiles.some(({ rank }) => rank > 0));

/** Two trade places, and with them how big they are. */
export const applyTrade = (memory: TileMemory, a: CallTile, b: CallTile): TileMemory => ({
	...memory, picked: memory.picked.map(other(a.id, b.id)), order: isPerson(a) === isPerson(b) ? memory.order.map(other(a.id, b.id)) : memory.order
});

/** So that the next arrangement begins where the two are then. */
export const tradePlaces = (before: TileArrangement, a: string, b: string): TileArrangement => ({ ...before, tiles: before.tiles.map((tile) => ({ ...tile, id: other(a, b)(tile.id) })) });

/** The shape of a picture that plays. A weaker line changes how many points it has, hardly the shape: nobody moves for that. */
export function aspectOf(width: number, height: number, had = 16 / 9): number {
	return width > 0 && height > 0 && Math.abs(width / height / had - 1) > 0.03 ? width / height : had;
}
