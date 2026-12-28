import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { loadCopy, loadQuietly } from './quietPhotos';

const gate = () => {
	let open = () => {};
	const waits = new Promise<void>((resolve) => { open = resolve; });
	return { waits, open };
};
const soon = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));

test('copies go first, two photos load at a time, and the last one in line comes first', async () => {
	const copy = gate(), photos = [1, 2, 3, 4].map(() => gate()), asked: number[] = [];
	const copied = loadCopy(() => copy.waits);
	const all = photos.map(({ waits }, index) => loadQuietly(async () => { asked.push(index); await waits; return true; }, () => true));
	await soon();
	expect(asked).toEqual([]);
	copy.open();
	await copied;
	await soon();
	expect(asked).toEqual([3, 2]);
	photos[3].open();
	await soon();
	expect(asked).toEqual([3, 2, 1]);
	for (const { open } of photos) open();
	expect(await Promise.all(all)).toEqual([true, true, true, true]);
	expect(asked).toEqual([3, 2, 1, 0]);
});

test('a copy that hangs holds the photos up only for a while', async () => {
	const copy = gate();
	const copied = loadCopy(() => copy.waits, 20);
	const photo = loadQuietly(async () => true, () => true);
	expect(await photo).toBe(true);
	copy.open();
	await copied;
	await soon();
	// Its end is not counted twice: the next copy still goes first.
	const second = gate(), asked: string[] = [];
	const other = loadCopy(() => second.waits);
	const after = loadQuietly(async () => { asked.push('photo'); return true; }, () => true);
	await soon();
	expect(asked).toEqual([]);
	second.open();
	await Promise.all([other, after]);
});

test('a photo of a room that was left is not loaded', async () => {
	let asked = 0;
	expect(await loadQuietly(async () => { asked += 1; return true; }, () => false)).toBe(false);
	expect(asked).toBe(0);
});

test('what failed is tried again by itself, what was refused is not', async () => {
	let failing = 0, refused = 0;
	expect(await loadQuietly(async () => { failing += 1; if (failing === 1) throw new Error('offline'); return failing === 3; }, () => true, [1, 1, 1])).toBe(false);
	expect(await loadQuietly(async () => { refused += 1; return null; }, () => true, [1, 1, 1])).toBe(false);
	await soon(40);
	expect([failing, refused]).toEqual([3, 1]);
});

test('opening a photo asks the server for nothing', () => {
	const image = readFileSync(new URL('./E2eeImage.svelte', import.meta.url), 'utf8');
	const opening = image.slice(image.indexOf('async function photo()'), image.indexOf('</script>'));
	expect(opening).not.toMatch(/\bread\(|fetch|loadPhoto|loadQuietly|\bload\(/);
});
