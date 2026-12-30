/**
 * What one request to the server carries. A weak line gets much at once in pieces, one after the other, and
 * after a no everything goes together, without what was taken back in the meantime.
 */
import * as Y from 'yjs';
import type { Scope } from './bridge';
import { askCounts } from './textLimits';

/** A weak line carries this much in the seconds a server waits for it. */
export const PORTION = 96 * 1024;
/** One request to a server from before it counted characters: it reads 2 MiB of text. */
const FULL = 1_500_000;
/** What a shared file may hold altogether, in one request to a newer server. */
const WHOLE_FILE = 12 * 1024 * 1024;
/** How much a request may carry. The server is asked only when that makes a difference. */
export async function room(scope: Scope, pending: Record<string, Uint8Array>): Promise<number> {
	if (Object.values(pending).reduce((sum, { length }) => sum + length, 0) <= FULL) return FULL;
	return await askCounts(scope).catch(() => null) === 'characters' ? WHOLE_FILE : FULL;
}

function joined(parts: Uint8Array[]): Uint8Array {
	const whole = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
	let at = 0;
	for (const part of parts) { whole.set(part, at); at += part.length; }
	return whole;
}
function written(write: (encoder: Y.UpdateEncoderV1) => void): Uint8Array {
	const encoder = new Y.UpdateEncoderV1();
	write(encoder);
	return encoder.toUint8Array();
}
/**
 * One change as several that follow each other: "Redo" brings back in one go what a large paste put in. Only
 * whole values are parted, never something from what it holds, and what was removed comes with the last piece.
 */
export function inPieces(update: Uint8Array): Uint8Array[] {
	if (update.length <= PORTION) return [update];
	const { structs, ds } = Y.decodeUpdate(update), client = structs[0]?.id.client;
	if (structs.some((struct) => struct.id.client !== client || !(struct instanceof Y.Item) || struct.content instanceof Y.ContentType)) return [update];
	const pieces: { from: number; values: Uint8Array[]; bytes: number }[] = [];
	for (const struct of structs) {
		const value = written((encoder) => struct.write(encoder, 0));
		let piece = pieces.at(-1);
		if (!piece || piece.bytes + value.length > PORTION) pieces.push(piece = { from: struct.id.clock, values: [], bytes: 0 });
		piece.values.push(value);
		piece.bytes += value.length;
	}
	if (pieces.length < 2) return [update];
	const nothingRemoved = Uint8Array.of(0), removed = written((encoder) => {
		encoder.writeLen(ds.clients.size);
		for (const [id, ranges] of [...ds.clients].sort((a, b) => b[0] - a[0])) {
			encoder.writeClient(id);
			encoder.writeLen(ranges.length);
			for (const range of ranges) { encoder.writeDsClock(range.clock); encoder.writeDsLen(range.len); }
		}
	});
	return pieces.map(({ from, values }, index) => joined([
		written((encoder) => { encoder.writeLen(1); encoder.writeLen(values.length); encoder.writeClient(client); encoder.writeLen(from); }),
		...values, index === pieces.length - 1 ? removed : nothingRemoved
	]));
}
/** What shows in a file. What waits in it for something that never came stays out: nobody sees it, and no server takes it. */
function shown<T>(update: Uint8Array, use: (doc: Y.Doc) => T): T {
	const doc = new Y.Doc();
	try {
		Y.applyUpdate(doc, update);
		doc.store.pendingStructs = null;
		doc.store.pendingDs = null;
		return use(doc);
	} finally { doc.destroy(); }
}
/** All that shows in a file, or what of it a server in this state lacks. */
export const settled = (update: Uint8Array, state?: Uint8Array) => shown(update, (doc) => Y.encodeStateAsUpdate(doc, state));
/** Everything the server doesn't have, as the file stands now: what was put in and taken out again travels empty. */
function asItStands(whole: Uint8Array, pending: Uint8Array): Uint8Array {
	return shown(whole, (doc) => {
		const known = Y.decodeStateVector(Y.encodeStateVector(doc));
		for (const [client, clock] of Y.parseUpdateMeta(pending).from) known.set(client, clock);
		const update = Y.encodeStateAsUpdate(doc, Y.encodeStateVector(known));
		return update.length < pending.length ? update : pending;
	});
}
/**
 * The changes that go out next, in the order they were made. `together`: all of them, as far as one request
 * holds them. The server takes or refuses them as one, so an undo has to travel with what it undoes.
 */
export function load({ update, pending }: { update: Uint8Array; pending: Record<string, Uint8Array> }, together: boolean, full: number): { ids: string[]; update: Uint8Array } {
	const all = Object.keys(pending);
	if (together) {
		const standing = asItStands(update, Y.mergeUpdates(Object.values(pending)));
		if (standing.length <= full) return { ids: all, update: standing };
	}
	let bytes = 0;
	const ids = all.filter((id, index) => { bytes += pending[id].length; return !index || bytes <= (together ? full : PORTION); });
	return { ids, update: Y.mergeUpdates(ids.map((id) => pending[id])) };
}
