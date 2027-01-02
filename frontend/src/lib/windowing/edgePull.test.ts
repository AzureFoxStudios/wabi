import { afterAll, beforeAll, expect, test } from 'bun:test';
import { createEdgePull } from './edgePull';

const before = { requestAnimationFrame: globalThis.requestAnimationFrame, MessageChannel: globalThis.MessageChannel, now: performance.now };
let clock = 0, takes = 5;
let drawn: (() => void) | null = null;
beforeAll(() => {
	performance.now = () => clock;
	globalThis.requestAnimationFrame = ((run: () => void) => { run(); return 1; }) as typeof requestAnimationFrame;
	// The next picture is there after `takes`.
	(globalThis as { MessageChannel: unknown }).MessageChannel = class {
		port1 = { onmessage: null as null | (() => void), close() {} };
		port2 = { postMessage: () => { drawn = () => { clock += takes; this.port1.onmessage?.(); }; } };
	};
});
afterAll(() => { Object.assign(globalThis, { requestAnimationFrame: before.requestAnimationFrame, MessageChannel: before.MessageChannel }); performance.now = before.now; });

const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));

test('the words in a column keep their width while the edge is pulled too fast for them, and get the new one when it rests', async () => {
	let column = 700;
	const style = { width: '', flex: '' }, around = { overflow: '' };
	const words = { get offsetWidth() { return style.width ? Number.parseInt(style.width, 10) : column; }, style, parentElement: { style: around } } as unknown as HTMLElement;
	const pull = createEdgePull(() => [words, null]);
	const step = (to: number) => { pull.step(() => { column = to; }); drawn?.(); drawn = null; };

	// Quick enough: they go with the edge.
	step(690);
	step(680);
	expect(words.offsetWidth).toBe(680);

	// A step that took 400 ms: from now on only the edge moves.
	takes = 400;
	step(670);
	step(660);
	step(640);
	expect(column).toBe(640);
	expect(words.offsetWidth).toBe(670);
	// They are wider than the column now, and end at its edge.
	expect(around.overflow).toBe('hidden');
	await wait(160);
	expect(words.offsetWidth).toBe(640);
	expect(around.overflow).toBe('');
	drawn?.();

	// The next pull knows that from the start, and letting go doesn't wait.
	step(600);
	expect(words.offsetWidth).toBe(640);
	takes = 5;
	pull.end();
	expect(style).toEqual({ width: '', flex: '' });
	drawn?.();
	// With fewer messages it is quick again.
	step(590);
	expect(words.offsetWidth).toBe(590);
});
