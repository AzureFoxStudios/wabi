/**
 * A change that writes more than once is tried out on a copy first: a table that moves with its formulas, or an order
 * that is kept for everybody. Yjs takes nothing back when a later step fails, and half of it done is a wrong number.
 */
import * as Y from 'yjs';
import { admitRoom, limitLike, withRoom } from './sharedLimits';

/** Throws what the change throws, also when a shared spreadsheet would no longer fit through its server. */
export function rehearse(data: Y.Map<unknown>, change: (copy: Y.Map<unknown>) => void): void {
	const doc = new Y.Doc();
	try {
		Y.applyUpdate(doc, Y.encodeStateAsUpdate(data.doc!));
		const copy = doc.getMap<unknown>('data');
		limitLike(copy, data);
		change(copy);
		admitRoom(copy);
	} finally { doc.destroy(); }
}
/** This many cells go out together. More would be too much in one piece for a weak line. */
const TOGETHER = 400;
/** `tried`: it went through `rehearse`. The whole change is one step for Undo, however long it takes, and if it is small it also reaches the others in one piece. */
export function asOneStep(data: Y.Map<unknown>, undo: Y.UndoManager, origin: unknown, cells: number, change: (data: Y.Map<unknown>) => void, tried = false): void {
	const usual = undo.captureTimeout;
	undo.stopCapturing();
	// Longer than any change takes, and shorter than the time since 1970, from which a new step counts.
	undo.captureTimeout = 24 * 60 * 60 * 1000;
	try {
		const all = () => { if (cells > TOGETHER) change(data); else data.doc!.transact(() => change(data), origin); };
		if (tried) withRoom(data, all); else all();
	} finally { undo.captureTimeout = usual; undo.stopCapturing(); }
}
