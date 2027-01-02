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
/** A list, the row in it, and what happens in it. */
function list() {
	const scroller = {}, row = { parentElement: { parentElement: scroller } } as unknown as Element;
	const happens = (type: string) => page.dispatchEvent(Object.defineProperties(new Event(type), { target: { value: scroller }, composedPath: { value: () => [row, scroller, page] } }));
	return { row, happens };
}
const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));

test('a row gets its keys at once, and while the list rolls only the last one does, when it stands still', async () => {
	watchRolling();
	const seen: string[] = [];
	const { row: under, happens } = list();
	const row = (name: string) => whenStill(under, () => seen.push(name), () => seen.push(`not ${name}`));

	expect(row('first')).toBe(true);
	expect(seen).toEqual(['first']);

	// A list that follows its newest message moves a step or two: the row under the mouse doesn't wait for that.
	happens('scroll');
	happens('scroll');
	expect(row('second')).toBe(true);
	expect(seen.splice(0)).toEqual(['first', 'second']);

	for (const name of ['a', 'b', 'c']) {
		happens('scroll');
		expect(row(name)).toBe(false);
		await wait(40);
	}
	expect(seen).toEqual(['not a', 'not b']);
	// It goes on rolling without another row coming under the mouse.
	for (let i = 0; i < 4; i++) { happens('scroll'); await wait(50); }
	expect(seen).toEqual(['not a', 'not b']);
	await wait(260);
	expect(seen).toEqual(['not a', 'not b', 'c']);
	expect(row('later')).toBe(true);
	seen.length = 0;

	// The wheel: from the first step on, also where a picture takes longer than the wait.
	happens('wheel');
	happens('scroll');
	let pictures = 0;
	inPicture = () => { if (pictures++ < 3) happens('scroll'); };
	expect(row('d')).toBe(false);
	await wait(300);
	expect(seen).toEqual([]);
	await wait(500);
	expect(seen).toEqual(['d']);
});

test('a list that rolls leaves the one beside it alone', async () => {
	watchRolling();
	const seen: string[] = [], one = list(), other = list();
	const row = (name: string, { row }: { row: Element }) => whenStill(row, () => seen.push(name), () => seen.push(`not ${name}`));
	// Both rolled at some time, and the wheel is turned over one of them now.
	other.happens('scroll');
	one.happens('wheel');
	one.happens('scroll');
	expect(row('other', other)).toBe(true);
	expect(row('one', one)).toBe(false);
	// The other one only makes room for a picture. The wheel is none of its business.
	other.happens('scroll');
	expect(row('other again', other)).toBe(true);
	// Going over there doesn't take the keys from the row that waits here.
	for (let i = 0; i < 3; i++) other.happens('scroll');
	expect(row('later', other)).toBe(false);
	await wait(300);
	expect(seen).toEqual(['other', 'other again', 'one', 'later']);
});
