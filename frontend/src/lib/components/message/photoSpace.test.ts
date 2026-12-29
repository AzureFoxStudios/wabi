import { expect, test } from 'bun:test';
import { waitingUrl } from '$lib/fileLinks/uploadLinks';
import { holdPhotoSpace, photoBox, whenNear, withPhotoSize } from './photoSpace';

/** As much of an <img> as the action touches. */
function image(src: string, natural = { width: 0, height: 0 }) {
	const listeners = new Map<string, () => void>(), style = new Map<string, string>();
	return {
		src, naturalWidth: natural.width, naturalHeight: natural.height, complete: natural.width > 0, shown: style,
		style: { setProperty: (name: string, value: string) => { style.set(name, value); }, removeProperty: (name: string) => { style.delete(name); } },
		addEventListener: (name: string, run: () => void) => listeners.set(name, run),
		removeEventListener: (name: string) => listeners.delete(name),
		fire(name: string, width = 0, height = 0) { this.naturalWidth = width; this.naturalHeight = height; listeners.get(name)?.(); },
		listeners
	};
}
const hold = (img: ReturnType<typeof image>, url: string) => holdPhotoSpace(img as unknown as HTMLImageElement, url);

test('a photo has a height before it loads, and exactly its own the next time', () => {
	const first = image('/uploads/a.jpg');
	const action = hold(first, '/uploads/a.jpg');
	expect(first.shown.get('aspect-ratio')).toBe('240 / 160');
	first.fire('load', 4000, 3000);
	expect(first.shown.size).toBe(0);
	action.destroy();
	expect(first.listeners.size).toBe(0);

	const again = image('/uploads/a.jpg?lk=1&le=9&ls=new');
	hold(again, '/uploads/a.jpg');
	expect(again.shown.get('aspect-ratio')).toBe('4000 / 3000');
	expect(again.shown.get('width')).toBe('min(100%, 420px, 4000px, calc(var(--media-h, 320px) * 1.3333))');
	expect(photoBox('/uploads/a.jpg').known).toBe(true);
	expect(photoBox('/uploads/b.jpg').known).toBe(false);
});

test('the cover of a post may take the whole column', () => {
	const cover = image('/uploads/cover.png');
	holdPhotoSpace(cover as unknown as HTMLImageElement, { url: '/uploads/cover.png', box: 'cover' });
	expect(cover.shown.get('aspect-ratio')).toBe('960 / 540');
	expect(cover.shown.get('width')).toBe('min(100%, 960px, calc(520px * 1.7778))');
	cover.fire('load', 400, 800);
	expect(photoBox('/uploads/cover.png', 'cover').width).toBe('min(100%, 400px, calc(520px * 0.5))');
});

test('the empty picture of a link on its way is not taken for the photo', () => {
	const img = image(waitingUrl('https://wabi.test/uploads/c.jpg'));
	hold(img, '/uploads/c.jpg');
	img.fire('load', 1, 1);
	expect(img.shown.size).toBe(2);
	expect(photoBox('/uploads/c.jpg').known).toBe(false);
	img.src = 'https://wabi.test/uploads/c.jpg?lk=1';
	img.fire('load', 100, 900);
	expect(img.shown.size).toBe(0);
	expect(photoBox('/uploads/c.jpg')['aspect-ratio']).toBe('100 / 900');
});

test('a photo that does not load, or that has its size already, keeps no room', () => {
	const broken = image('/uploads/d.jpg');
	hold(broken, '/uploads/d.jpg');
	broken.fire('error');
	expect(broken.shown.size).toBe(0);
	const tile = image('blob:x');
	hold(tile, '');
	tile.fire('load', 10, 10);
	expect(tile.shown.size).toBe(0);
});

test('a picture far off the screen waits; without the browser part it does not', () => {
	const saved = { observer: globalThis.IntersectionObserver, style: globalThis.getComputedStyle };
	let reached = 0;
	try {
		(globalThis as any).IntersectionObserver = undefined;
		whenNear({} as Element, () => { reached += 1; });
		expect(reached).toBe(1);

		let tell = (_: { isIntersecting: boolean }[]) => {}, given: any, stopped = 0;
		(globalThis as any).IntersectionObserver = class {
			constructor(run: typeof tell, options: unknown) { tell = run; given = options; }
			observe() {}
			disconnect() { stopped += 1; }
		};
		const scroller = { overflowY: 'auto', parentElement: null };
		const row = { overflowY: 'visible', parentElement: scroller };
		(globalThis as any).getComputedStyle = (element: unknown) => element;
		whenNear({ parentElement: row } as unknown as Element, () => { reached += 1; });
		expect(given.root).toBe(scroller);
		tell([{ isIntersecting: false }]);
		expect(reached).toBe(1);
		tell([{ isIntersecting: true }]);
		expect([reached, stopped]).toEqual([2, 1]);
	} finally {
		Object.assign(globalThis, { IntersectionObserver: saved.observer, getComputedStyle: saved.style });
	}
});

test('a photo whose message says its size has its own room the first time', () => {
	expect(photoBox(withPhotoSize('/uploads/told.jpg', { width: 960, height: 640 }))).toMatchObject({ 'aspect-ratio': '960 / 640', known: true });
	// What was seen counts more than what a message says.
	expect(photoBox(withPhotoSize('/uploads/told.jpg', { width: 1, height: 900 }))['aspect-ratio']).toBe('960 / 640');
	for (const size of [undefined, null, {}, { width: 0, height: 5 }, { width: 'wide', height: 5 }, { width: Infinity, height: 5 }]) {
		expect(photoBox(withPhotoSize('/uploads/untold.jpg', size)).known).toBe(false);
	}
});
