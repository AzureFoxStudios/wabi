import { beforeEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { boardStore } from './boardStore';

// Regression: every pasted or dropped picture gets a layer of its own, locked so it can be drawn
// over. Once locked layers refused new content they refused that picture too, without a word:
// the file was uploaded and the board stayed empty.
describe('what is pasted or dropped lands on the locked layer made for it', () => {
	const doc = () => boardStore.getSnapshotDocument();
	const picture = (layerId: string) => ({ id: 'pic', type: 'image', src: '/x.png', x: 0, y: 0, width: 10, height: 10, layerId }) as never;
	let layerId = '';
	beforeEach(() => {
		boardStore.setBoardId('imports');
		boardStore.setDocument({ boardId: 'imports', version: 1, elements: [], layers: [] } as never);
		layerId = boardStore.addLayer({ name: 'Image', kind: 'reference', visible: true, locked: true, opacity: 1, order: -1 } as never).id;
	});

	test('the picture is there, on its own layer, which stays locked', () => {
		boardStore.placeImport(picture(layerId));
		expect(doc().elements.map((el) => [el.id, el.layerId])).toEqual([['pic', layerId]]);
		expect(doc().layers.find((layer) => layer.id === layerId)?.locked).toBe(true);
	});

	test('drawing on a locked layer is still refused', () => {
		boardStore.addElement(picture(layerId));
		expect(doc().elements).toEqual([]);
	});

	test('one undo takes the picture away', () => {
		boardStore.placeImport(picture(layerId));
		boardStore.undo();
		expect(doc().elements).toEqual([]);
	});

	test('imports use it, and a picture that loads late is drawn', () => {
		const canvas = readFileSync(new URL('../components/WhiteboardCanvas.svelte', import.meta.url), 'utf8');
		expect(canvas).toContain('boardStore.placeImport(imageEl)');
		const renderer = readFileSync(new URL('./boardRenderer.ts', import.meta.url), 'utf8');
		expect(renderer).toMatch(/addEventListener\('load', pictureLoaded\)/);
		expect(renderer).toMatch(/contentKey = `[^|]*getPictureEpoch\(\)/);
	});
});
