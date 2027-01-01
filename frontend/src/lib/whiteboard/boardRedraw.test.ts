import { afterEach, beforeEach, expect, setSystemTime, test } from 'bun:test';
import { boardStore } from './boardStore';

// A layer is drawn again when `updatedAt` of something on it differs. So it has to differ after every change, also when
// two come within one millisecond, and when the change of somebody else brings none.
const at = () => boardStore.getSnapshotDocument().elements.map(({ updatedAt }) => updatedAt);
beforeEach(() => {
	setSystemTime(new Date(1_000_000));
	boardStore.setBoardId('redraw');
	boardStore.setDocument({ boardId: 'redraw', version: 1, layers: [{ id: 'main', name: 'Main', order: 0 }], elements: ['a', 'b'].map((id) => ({ id, type: 'rect', x: 0, y: 0, width: 10, height: 10, layerId: 'main', updatedAt: 1_000_000 })) } as never);
});
afterEach(() => { setSystemTime(); });

test('every change of a thing on the board is drawn', () => {
	const seen = [at()];
	for (const move of [
		() => boardStore.updateElement('a', { x: 1 }),
		() => boardStore.updateElement('a', { x: 2 }),
		() => boardStore.updateElementsBatch([{ id: 'a', partial: { x: 3 } }]),
		() => boardStore.updateElementsSilent([{ id: 'a', partial: { strokeColor: '#ff0000' } }])
	]) {
		move();
		seen.push(at());
	}
	expect(new Set(seen.map(([a]) => a)).size).toBe(5);
	expect(new Set(seen.map(([, b]) => b)).size).toBe(1);
});
