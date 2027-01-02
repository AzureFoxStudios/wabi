import { afterAll, beforeAll, expect, test } from 'bun:test';

const before = { ResizeObserver: globalThis.ResizeObserver, getComputedStyle: globalThis.getComputedStyle, document: globalThis.document };
const made: Array<{ see: (entries: { target: unknown }[]) => void; watched: Set<unknown> }> = [];
let asked = 0;
beforeAll(() => {
	Object.assign(globalThis, {
		ResizeObserver: class {
			watched = new Set<unknown>();
			constructor(public see: (entries: { target: unknown }[]) => void) { made.push(this); }
			observe(target: unknown) { this.watched.add(target); }
			unobserve(target: unknown) { this.watched.delete(target); }
		},
		document: { documentElement: {} },
		getComputedStyle: () => { asked++; return { fontSize: '18px', getPropertyValue: () => '1.5' }; }
	});
});
afterAll(() => { Object.assign(globalThis, before); });

const { measureOnResize, textSize } = await import('./measureTogether');

test('one observer measures all rows, one after the other, and forgets those that are gone', () => {
	const rows = [{}, {}, {}] as Element[], seen: number[] = [];
	const stops = rows.map((row, index) => measureOnResize(row, () => seen.push(index)));
	expect(made.length).toBe(1);
	made[0].see(rows.map((target) => ({ target })));
	expect(seen).toEqual([0, 1, 2]);
	stops[1]();
	expect(made[0].watched.size).toBe(2);
	made[0].see(rows.map((target) => ({ target })));
	expect(seen).toEqual([0, 1, 2, 0, 2]);
});

test('the size of the text is read once for all rows measured in one go, and anew the next time', async () => {
	asked = 0;
	for (let i = 0; i < 200; i++) expect(textSize()).toEqual({ size: 18, scale: 1.5 });
	expect(asked).toBe(1);
	await Promise.resolve();
	textSize();
	expect(asked).toBe(2);
});
