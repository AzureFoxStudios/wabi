/**
 * A change that writes more than once is tried out on a copy first: a table that moves with its formulas, or an order
 * that is kept for everybody. Yjs takes nothing back when a later step fails, and half of it done is a wrong number.
 */
import * as Y from 'yjs';
import { fitsServer, limitLike } from './sharedLimits';

/** Throws what the change throws, or `full` when a shared spreadsheet would no longer fit through its server. */
export function rehearse(data: Y.Map<unknown>, shared: boolean, change: (copy: Y.Map<unknown>) => void, full: string): void {
	const doc = new Y.Doc();
	try {
		Y.applyUpdate(doc, Y.encodeStateAsUpdate(data.doc!));
		const copy = doc.getMap<unknown>('data');
		limitLike(copy, data);
		change(copy);
		if (shared && !fitsServer(copy)) throw new Error(full);
	} finally { doc.destroy(); }
}
