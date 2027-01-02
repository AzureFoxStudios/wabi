import { afterEach, beforeEach, expect, test } from 'bun:test';
import { showNewest, stillFollows } from '$lib/messageViewport';
import { followGrowth } from './followGrowth';

/** A conversation in a window 400 high, which cannot be scrolled past its end. */
function conversation(height: number) {
	let top = 0;
	const end = () => Math.max(0, height - 400);
	const list = {
		children: [{}],
		clientHeight: 400,
		get scrollHeight() { return height; },
		set scrollHeight(to: number) { height = to; top = Math.min(top, end()); },
		get scrollTop() { return top; },
		set scrollTop(to: number) { top = Math.max(0, Math.min(to, end())); }
	};
	return list as typeof list & HTMLElement;
}

const real = { ResizeObserver: globalThis.ResizeObserver, MutationObserver: globalThis.MutationObserver, requestAnimationFrame: globalThis.requestAnimationFrame };
let resized = () => {};
beforeEach(() => {
	class Sizes { constructor(told: () => void) { resized = told; } observe() {} disconnect() {} }
	class Rows { observe() {} disconnect() {} }
	Object.assign(globalThis, { ResizeObserver: Sizes, MutationObserver: Rows, requestAnimationFrame: (run: () => void) => { run(); return 0; } });
});
afterEach(() => { Object.assign(globalThis, real); });

const below = (list: HTMLElement) => list.scrollHeight - list.scrollTop - list.clientHeight;

test('what grows at the end is followed', () => {
	const list = conversation(1000);
	showNewest(list);
	followGrowth(list, () => true);
	list.scrollHeight = 1300;
	resized();
	expect(below(list)).toBe(0);
});

test('the room that was left does not hide that the new one has grown', () => {
	// Both rooms stand in the list while one gives way to the other.
	const list = conversation(3000);
	showNewest(list);
	followGrowth(list, () => true);
	// The old one goes, the newest message is shown, and a card grows before the sizes are told.
	list.scrollHeight = 1600;
	showNewest(list);
	list.scrollHeight = 1900;
	resized();
	expect(below(list)).toBe(0);
});

test('without growth nobody is moved, and a reader further up never is', () => {
	const list = conversation(3000);
	showNewest(list);
	let following = true;
	followGrowth(list, () => following);
	list.scrollTop -= 100;
	following = stillFollows(list, following);
	resized();
	expect([following, below(list)]).toEqual([true, 100]);
	list.scrollTop -= 500;
	following = stillFollows(list, following);
	list.scrollHeight = 3400;
	resized();
	expect([following, below(list)]).toEqual([false, 1000]);
	// Back near the end, at what came meanwhile.
	list.scrollTop = 2900;
	following = stillFollows(list, following);
	resized();
	expect([following, below(list)]).toEqual([true, 100]);
});
