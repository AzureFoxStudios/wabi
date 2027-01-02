import { afterAll, beforeAll, expect, test } from 'bun:test';

const before = globalThis.document, frame = globalThis.requestAnimationFrame;
const page = new EventTarget();
/** What happens in a picture before the code that waits for it. */
let inPicture: (() => void) | null = null;
beforeAll(() => {
	(globalThis as { document: unknown }).document = page;
	globalThis.requestAnimationFrame = ((run: (at: number) => void) => setTimeout(() => { inPicture?.(); run(0); }, 1)) as unknown as typeof requestAnimationFrame;
});
afterAll(() => { (globalThis as { document: unknown }).document = before; globalThis.requestAnimationFrame = frame; });

const { watchRolling, whenStill } = await import('./streamStill');
const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));

test('a row gets its keys at once, and while the list rolls only the last one does, when it stands still', async () => {
	watchRolling();
	const seen: string[] = [];
	const row = (name: string) => whenStill(() => seen.push(name), () => seen.push(`not ${name}`));

	expect(row('first')).toBe(true);
	expect(seen).toEqual(['first']);

	// A list that follows its newest message moves a step or two: the row under the mouse doesn't wait for that.
	page.dispatchEvent(new Event('scroll'));
	page.dispatchEvent(new Event('scroll'));
	expect(row('second')).toBe(true);
	expect(seen.splice(0)).toEqual(['first', 'second']);

	for (const name of ['a', 'b', 'c']) {
		page.dispatchEvent(new Event('scroll'));
		expect(row(name)).toBe(false);
		await wait(40);
	}
	expect(seen).toEqual(['not a', 'not b']);
	// It goes on rolling without another row coming under the mouse.
	for (let i = 0; i < 4; i++) { page.dispatchEvent(new Event('scroll')); await wait(50); }
	expect(seen).toEqual(['not a', 'not b']);
	await wait(260);
	expect(seen).toEqual(['not a', 'not b', 'c']);
	expect(row('later')).toBe(true);
	seen.length = 0;

	// The wheel: from the first step on, also where a picture takes longer than the wait.
	page.dispatchEvent(new Event('wheel'));
	page.dispatchEvent(new Event('scroll'));
	let pictures = 0;
	inPicture = () => { if (pictures++ < 3) page.dispatchEvent(new Event('scroll')); };
	expect(row('d')).toBe(false);
	await wait(300);
	expect(seen).toEqual([]);
	await wait(500);
	expect(seen).toEqual(['d']);
});
