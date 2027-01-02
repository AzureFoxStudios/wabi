import { expect, test } from 'bun:test';
import { moved, slotAt, slotBeside, slotNow, slotsFor } from './moves';

const rows = () => [{ kind: 'text', name: 'a', inside: false }, { kind: 'folder', name: 'F', inside: false }, { kind: 'text', name: 'b', inside: true }, { kind: 'text', name: 'c', inside: true }, { kind: 'text', name: 'd', inside: false }];
const line = (list: { name: string; inside: boolean }[]) => list.map((row) => (row.inside ? `>${row.name}` : row.name)).join(' ');

test('a room goes into a folder and out of it again with the arrow keys', () => {
	let list = rows();
	const seen = [line(list)];
	for (let slot; (slot = slotBeside(list, list.findIndex((row) => row.name === 'a'), 1)); ) { list = moved(list, list.findIndex((row) => row.name === 'a'), slot); seen.push(line(list)); }
	expect(seen).toEqual(['a F >b >c d', 'F >a >b >c d', 'F >b >a >c d', 'F >b >c >a d', 'F >b >c a d', 'F >b >c d a']);
	for (let slot; (slot = slotBeside(list, list.findIndex((row) => row.name === 'a'), -1)); ) { list = moved(list, list.findIndex((row) => row.name === 'a'), slot); expect(seen).toContain(line(list)); }
	expect(line(list)).toBe(seen[0]);
});
test('a folder takes its rooms along and never lands in another one', () => {
	const list = [...rows(), { kind: 'folder', name: 'G', inside: false }, { kind: 'text', name: 'e', inside: true }];
	expect(slotsFor(list, 1)).toEqual([{ at: 0, inside: false }, { at: 1, inside: false }, { at: 2, inside: false }, { at: 4, inside: false }]);
	expect(line(moved(list, 1, { at: 4, inside: false }))).toBe('a d G >e F >b >c');
});
test('under the pointer: the lower half of the last room stays in the folder, the upper half of the next one does not', () => {
	expect(line(moved(rows(), 0, slotAt(rows(), 0, 3, true)))).toBe('F >b >c >a d');
	expect(line(moved(rows(), 0, slotAt(rows(), 0, 4, false)))).toBe('F >b >c a d');
	expect(line(moved(rows(), 0, slotAt(rows(), 0, 1, true)))).toBe('F >a >b >c d');
	expect(line(moved(rows(), 4, slotAt(rows(), 4, 0, false)))).toBe('d a F >b >c');
	expect(slotAt(rows(), 1, 2, true)).toEqual(slotNow(rows(), 1));
});
test('rules have no folders', () => {
	const list: { name: string; inside?: boolean }[] = [{ name: 'a' }, { name: 'b' }, { name: 'c' }];
	expect(moved(list, 0, slotAt(list, 0, 2, true)).map((row) => row.name).join('')).toBe('bca');
	expect(slotBeside(list, 0, -1)).toBeNull();
});
