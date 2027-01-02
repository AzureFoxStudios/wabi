/**
 * What this person does with the pictures of a call, around the arithmetic in callTiles.ts:
 * who is picked, who traded places, who wants all of their picture, and what stays on this
 * device for as long as the call lasts. No names go in here, only the ids of tiles.
 */
import { arrangeTiles, pickTile, type CallTile, type TileArrangement, type TileRoom } from './callTiles';

export const GONE_MS = 60_000;
export const DOUBLE_MS = 200;
export const MANY = 12;
export const STILL_MS = 150;

export interface TileMemory {
	picked: string[];
	order: string[];
	whole: string[];
	filled: string | null;
	gone: Record<string, { at: number; pick?: number; seat?: number; whole?: boolean }>;
}

export const emptyMemory = (): TileMemory => ({ picked: [], order: [], whole: [], filled: null, gone: {} });

const keyOf = (callId: string) => `wabi.call-tiles.${callId}`;

export function loadMemory(callId: string, store: Pick<Storage, 'getItem'> | null = typeof sessionStorage === 'undefined' ? null : sessionStorage): TileMemory {
	if (!callId || !store) return emptyMemory();
	try {
		const raw = store.getItem(keyOf(callId));
		if (!raw) return emptyMemory();
		const parsed = JSON.parse(raw) as Partial<TileMemory>;
		return {
			picked: Array.isArray(parsed.picked) ? parsed.picked.filter((id) => typeof id === 'string') : [],
			order: Array.isArray(parsed.order) ? parsed.order.filter((id) => typeof id === 'string') : [],
			whole: Array.isArray(parsed.whole) ? parsed.whole.filter((id) => typeof id === 'string') : [],
			filled: typeof parsed.filled === 'string' ? parsed.filled : null,
			gone: parsed.gone && typeof parsed.gone === 'object' ? parsed.gone : {}
		};
	} catch {
		return emptyMemory();
	}
}

export function saveMemory(callId: string, memory: TileMemory, store: Pick<Storage, 'setItem' | 'removeItem'> | null = typeof sessionStorage === 'undefined' ? null : sessionStorage): void {
	if (!callId || !store) return;
	store.setItem(keyOf(callId), JSON.stringify(memory));
}

export function forgetMemory(callId: string, store: Pick<Storage, 'removeItem'> | null = typeof sessionStorage === 'undefined' ? null : sessionStorage): void {
	if (!callId || !store) return;
	store.removeItem(keyOf(callId));
}

/** Cameras and screens all go in. Of people without a picture, only as many as can still be seen. */
export function tilesThatFit(tiles: readonly CallTile[], picked: readonly string[], room: TileRoom): { tiles: CallTile[]; hidden: string[] } {
	const pictures = tiles.filter((tile) => tile.kind !== 'person');
	const people = tiles.filter((tile) => tile.kind === 'person');
	if (!people.length) return { tiles: [...tiles], hidden: [] };
	const gap = room.gap ?? 8;
	const width = Math.max(1, room.width), height = Math.max(1, room.height);
	const places = Math.max(1, Math.floor(Math.min(
		(width * height) / ((72 + gap) * (56 + gap)),
		Math.floor((width + gap) / (72 + gap)) * Math.max(1, Math.floor((height + gap) / (56 + gap)))
	)));
	const keepPeople = Math.max(0, places - pictures.length);
	const chosen = new Set(picked);
	const kept: CallTile[] = [], hidden: string[] = [];
	for (const person of people) {
		if (chosen.has(person.id) || kept.length < keepPeople) kept.push(person);
		else hidden.push(person.id);
	}
	return { tiles: [...pictures, ...kept], hidden };
}

/** Seat order: what this person last put them in, then whoever is new, pictures before people without one. */
export function seated(tiles: readonly CallTile[], order: readonly string[]): CallTile[] {
	const byId = new Map(tiles.map((tile) => [tile.id, tile]));
	const seen = new Set<string>();
	const out: CallTile[] = [];
	for (const id of order) {
		const tile = byId.get(id);
		if (tile) { out.push(tile); seen.add(id); }
	}
	for (const tile of tiles) if (!seen.has(tile.id) && tile.kind !== 'person') out.push(tile);
	for (const tile of tiles) if (!seen.has(tile.id) && tile.kind === 'person') out.push(tile);
	return out;
}

export function swapSeats(order: readonly string[], a: string, b: string, present: readonly string[]): string[] {
	const next = seated(present.map((id) => ({ id, kind: 'camera' as const })), order).map((tile) => tile.id);
	const i = next.indexOf(a), j = next.indexOf(b);
	if (i < 0 || j < 0 || i === j) return next;
	[next[i], next[j]] = [next[j], next[i]];
	return next;
}

/** A pick of somebody who is gone leaves with them, and comes back if they come back within a minute. */
export function rememberGone(memory: TileMemory, present: readonly string[], now: number): TileMemory {
	const here = new Set(present);
	const gone = { ...memory.gone };
	for (const [id, was] of Object.entries(gone)) if (now - was.at > GONE_MS) delete gone[id];
	let picked = [...memory.picked], whole = [...memory.whole], order = [...memory.order], filled = memory.filled;
	for (const id of [...picked, ...whole, ...order, ...(filled ? [filled] : [])]) {
		if (here.has(id) || gone[id]) continue;
		gone[id] = {
			at: now,
			pick: picked.includes(id) ? picked.indexOf(id) : undefined,
			seat: order.includes(id) ? order.indexOf(id) : undefined,
			whole: whole.includes(id) || undefined
		};
	}
	picked = picked.filter((id) => here.has(id));
	whole = whole.filter((id) => here.has(id));
	order = order.filter((id) => here.has(id));
	if (filled && !here.has(filled)) filled = null;
	for (const id of present) {
		const was = gone[id];
		if (!was || now - was.at > GONE_MS) { delete gone[id]; continue; }
		if (was.pick !== undefined && !picked.includes(id)) picked.splice(Math.min(was.pick, picked.length), 0, id);
		if (was.whole && !whole.includes(id)) whole.push(id);
		if (was.seat !== undefined && !order.includes(id)) order.splice(Math.min(was.seat, order.length), 0, id);
		delete gone[id];
	}
	return { picked: picked.slice(0, 3), order, whole, filled, gone };
}

export function arrangeCall(tiles: readonly CallTile[], memory: TileMemory, room: TileRoom, before?: TileArrangement | null): { arrangement: TileArrangement; hidden: string[]; seated: CallTile[] } {
	const withWhole = tiles.map((tile) => memory.whole.includes(tile.id) ? { ...tile, whole: true } : tile);
	const fit = tilesThatFit(withWhole, memory.picked, room);
	const order = seated(fit.tiles, memory.order);
	const arrangement = arrangeTiles(order, memory.picked, room, before);
	const hidden = [...fit.hidden, ...(arrangement.more?.ids ?? [])];
	if (!hidden.length) return { arrangement, hidden, seated: order };
	if (arrangement.more) return { arrangement: { ...arrangement, more: { ids: hidden, rect: arrangement.more.rect } }, hidden, seated: order };
	const last = [...arrangement.tiles].reverse().find((tile) => !memory.picked.includes(tile.id) && order.find((one) => one.id === tile.id)?.kind === 'person')
		?? [...arrangement.tiles].reverse().find((tile) => !memory.picked.includes(tile.id));
	if (!last) return { arrangement, hidden, seated: order };
	return {
		arrangement: {
			...arrangement,
			tiles: arrangement.tiles.filter((tile) => tile.id !== last.id),
			more: { ids: [...hidden, last.id], rect: { x: last.x, y: last.y, width: last.width, height: last.height } }
		},
		hidden: [...hidden, last.id],
		seated: order
	};
}

export function scaleArrangement(before: TileArrangement, room: TileRoom): TileArrangement {
	const width = Math.max(1, room.width), height = Math.max(1, room.height), gap = room.gap ?? before.room.gap;
	const sx = width / Math.max(1, before.room.width), sy = height / Math.max(1, before.room.height);
	const scale = ({ x, y, width: w, height: h }: { x: number; y: number; width: number; height: number }) => ({
		x: Math.round(x * sx), y: Math.round(y * sy), width: Math.max(0, Math.round(w * sx)), height: Math.max(0, Math.round(h * sy))
	});
	return {
		room: { width, height, gap },
		tiles: before.tiles.map((tile) => ({ ...tile, ...scale(tile) })),
		more: before.more ? { ids: before.more.ids, rect: scale(before.more.rect) } : null
	};
}

/** The neighbour in that direction: closest along the way, then closest beside it. */
export function neighbourOf(tiles: readonly { id: string; x: number; y: number; width: number; height: number }[], id: string, dx: number, dy: number): string | null {
	const from = tiles.find((tile) => tile.id === id);
	if (!from) return null;
	const [sx, sy] = [from.x + from.width / 2, from.y + from.height / 2];
	let best: { id: string; cost: number } | null = null;
	for (const tile of tiles) {
		if (tile.id === id) continue;
		const along = (tile.x + tile.width / 2 - sx) * dx + (tile.y + tile.height / 2 - sy) * dy;
		if (along <= 4) continue;
		const beside = Math.abs((tile.x + tile.width / 2 - sx) * dy) + Math.abs((tile.y + tile.height / 2 - sy) * dx);
		const cost = along + beside * 2;
		if (!best || cost < best.cost) best = { id: tile.id, cost };
	}
	return best?.id ?? null;
}

export function applyPick(memory: TileMemory, id: string): TileMemory {
	return { ...memory, picked: pickTile(memory.picked, id), filled: null };
}

export function applyFill(memory: TileMemory, id: string): TileMemory {
	return { ...memory, filled: memory.filled === id ? null : id };
}

export function applySame(memory: TileMemory): TileMemory {
	return { ...memory, picked: [], filled: null };
}

export function applyWhole(memory: TileMemory, id: string): TileMemory {
	return { ...memory, whole: memory.whole.includes(id) ? memory.whole.filter((one) => one !== id) : [...memory.whole, id] };
}

export function applySwap(memory: TileMemory, a: string, b: string, present: readonly string[]): TileMemory {
	const order = swapSeats(memory.order.length ? memory.order : present, a, b, present);
	const swap = (id: string) => (id === a ? b : id === b ? a : id);
	return { ...memory, order, picked: memory.picked.map(swap), filled: memory.filled ? swap(memory.filled) : null };
}

/** Mouse: wait a moment so a double-click does not pick first. Touch: the tap is the click. */
export function waitsForDouble(pointer: string | undefined): boolean {
	return pointer !== 'touch' && pointer !== 'pen';
}
