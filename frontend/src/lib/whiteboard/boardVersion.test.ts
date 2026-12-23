import { beforeEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { boardStore } from './boardStore';

// The server owns the version: it refuses a save that does not carry the number it last gave
// (whiteboard_ops.rs). Regression: the store raised its own copy on every edit. A stroke was put
// right by the reply to its patch; "Who can draw", the canvas colour and a formula have no such
// reply, so their save was refused and the board went back to how it was.
describe('the board repeats the version the server gave it', () => {
	const version = () => boardStore.getSnapshotDocument().version;
	beforeEach(() => {
		boardStore.setBoardId('version');
		boardStore.setDocument({ boardId: 'version', version: 7, elements: [], layers: [] } as never);
	});

	test('after who can draw changes', () => {
		boardStore.setWhiteboardPolicy({ access: 'open', writeAccess: 'anyone', drawRole: 'moderators' } as never);
		expect(version()).toBe(7);
		expect(boardStore.getSnapshotDocument().policy.drawRole).toBe('moderators');
	});

	test('after the canvas colour changes', () => {
		boardStore.setCanvasBgColor('#f4f1e9');
		expect(version()).toBe(7);
	});

	test('after an element is added, moved and removed', () => {
		boardStore.addElement({ id: 'a', type: 'rect', x: 0, y: 0, width: 10, height: 10 } as never);
		boardStore.updateElement('a', { x: 5 } as never);
		boardStore.deleteElements(['a']);
		expect(version()).toBe(7);
	});

	test('after a formula has its picture: the board draws again, and that is all', () => {
		let draws = 0;
		const stop = boardStore.subscribe(() => { draws += 1; });
		const before = draws;
		boardStore.repaint();
		stop();
		expect(draws).toBeGreaterThan(before);
		expect(version()).toBe(7);
		// The picture counts in the layer's cache key too, or the layer keeps the plain text it drew first.
		const math = readFileSync(new URL('./mathRender.ts', import.meta.url), 'utf8');
		expect(math).toContain('img.onload = pictureLoaded;');
		expect(readFileSync(new URL('./boardRenderer.ts', import.meta.url), 'utf8')).toMatch(/contentKey = `[^|]*getPictureEpoch\(\)/);
		// Parsed into the live page, its inline styles are dropped on the desktop.
		expect(math).not.toContain('host.innerHTML');
	});
});
