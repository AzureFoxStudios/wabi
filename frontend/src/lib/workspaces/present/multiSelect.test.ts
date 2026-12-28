import { describe, expect, test } from 'bun:test';
import * as Y from 'yjs';
import { initialize, collection, readSlides } from './model';
import { setDesign, presetDesign, readDesign, patchSceneObjects, removeSceneObjects, addSceneObjects } from './nativeScene';
import type { ArtifactSession } from '../session';

function fixture() {
	const doc = new Y.Doc(), root = doc.getMap('data');
	initialize(root);
	const slideId = readSlides(root)[0].id;
	setDesign(root, slideId, presetDesign('comparison', 'Title', 'Left'));
	const origin = { who: 'test' };
	const session = { editable: true, isClosed: false, scope: { isCurrent: () => true }, data: root, doc, origin } as unknown as ArtifactSession;
	const design = collection(root).get(slideId)!.get('design') as Y.Map<unknown>;
	const undo = new Y.UndoManager(design, { trackedOrigins: new Set([origin]), captureTimeout: 0 });
	return { doc, root, slideId, session, undo };
}

describe('multi-object edits are one Yjs transaction (one undo)', () => {
	test('patching several objects is undone together', () => {
		const { root, slideId, session, undo } = fixture();
		const before = readDesign(root, slideId)!.objects.map((o) => ({ id: o.id, x: o.x, y: o.y }));
		patchSceneObjects(session, slideId, before.map((o) => ({ id: o.id, patch: { x: o.x + 0.02, y: o.y + 0.05 } })));
		const moved = readDesign(root, slideId)!.objects;
		for (const [i, o] of moved.entries()) { expect(o.x).toBeCloseTo(before[i].x + 0.02); expect(o.y).toBeCloseTo(before[i].y + 0.05); }
		undo.undo();
		const back = readDesign(root, slideId)!.objects;
		for (const [i, o] of back.entries()) { expect(o.x).toBe(before[i].x); expect(o.y).toBe(before[i].y); }
		expect(undo.undoStack.length).toBe(0);
	});
	test('a bad patch writes nothing (all or none)', () => {
		const { root, slideId, session, undo } = fixture();
		const [a, b] = readDesign(root, slideId)!.objects;
		expect(() => patchSceneObjects(session, slideId, [{ id: a.id, patch: { x: 0.01 } }, { id: b.id, patch: { x: 5 } }])).toThrow();
		expect(readDesign(root, slideId)!.objects[0].x).toBe(a.x);
		expect(undo.undoStack.length).toBe(0);
	});
	test('removing several objects is one undo step', () => {
		const { root, slideId, session, undo } = fixture();
		const ids = readDesign(root, slideId)!.objects.map((o) => o.id);
		removeSceneObjects(session, slideId, ids.slice(0, 2));
		expect(readDesign(root, slideId)!.objects.length).toBe(ids.length - 2);
		expect(undo.undoStack.length).toBe(1);
		undo.undo();
		expect(readDesign(root, slideId)!.objects.length).toBe(ids.length);
	});
	test('pasting a group keeps order on top, one undo step, and respects the object limit', () => {
		const { root, slideId, session, undo } = fixture();
		const before = readDesign(root, slideId)!.objects;
		const items = before.map(({ id: _id, z: _z, ...rest }) => rest);
		const made = addSceneObjects(session, slideId, items);
		expect(made.length).toBe(items.length);
		const after = readDesign(root, slideId)!.objects;
		expect(after.length).toBe(before.length * 2);
		const zs = made.map((id) => after.find((o) => o.id === id)!.z);
		expect(zs).toEqual([...zs].sort((a, b) => a - b));
		expect(Math.min(...zs)).toBeGreaterThan(Math.max(...before.map((o) => o.z)));
		expect(undo.undoStack.length).toBe(1);
		undo.undo();
		expect(readDesign(root, slideId)!.objects.length).toBe(before.length);
		expect(() => addSceneObjects(session, slideId, Array.from({ length: 70 }, () => items[0]))).toThrow('64');
	});
});
