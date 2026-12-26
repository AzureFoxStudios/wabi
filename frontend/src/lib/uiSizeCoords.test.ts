import { describe, expect, test } from 'bun:test';
import { installZoomCoordinates } from './uiSizeCoords';

/** Just enough of a browser that answers in grown pixels, as one with CSS zoom does. */
function fakeWindow() {
	class DOMRect { constructor(public x: number, public y: number, public width: number, public height: number) {} get left() { return this.x; } get right() { return this.x + this.width; } }
	class MouseEvent { isTrusted = true; get clientX() { return 250; } get clientY() { return 125; } }
	class Touch { get clientX() { return 250; } }
	class Element { getBoundingClientRect() { return new DOMRect(125, 250, 500, 50); } getClientRects() { return [new DOMRect(125, 250, 500, 50)]; } }
	const asked: number[][] = [];
	class Document { elementFromPoint(x: number, y: number) { asked.push([x, y]); return null; } }
	const win: any = { DOMRect, MouseEvent, Touch, Element, Document };
	Object.defineProperty(win, 'innerWidth', { get: () => 1500, configurable: true });
	return { win, asked };
}

describe('positions while a tab is grown with CSS zoom', () => {
	test('pointer, boxes and window all answer in the page\'s own pixels', () => {
		const { win, asked } = fakeWindow();
		const fix = installZoomCoordinates(() => 1.25, win);
		expect(new win.MouseEvent().clientX).toBe(200);
		expect(new win.Touch().clientX).toBe(200);
		expect(new win.Element().getBoundingClientRect()).toMatchObject({ x: 100, y: 200, width: 400, right: 500 });
		expect(new win.Element().getClientRects()[0].width).toBe(400);
		expect(win.innerWidth).toBe(1200);
		new win.Document().elementFromPoint(200, 100);
		expect(asked).toEqual([[250, 125]]);
		fix.remove();
		expect(new win.MouseEvent().clientX).toBe(250);
		expect(new win.Element().getBoundingClientRect().x).toBe(125);
		expect(win.innerWidth).toBe(1500);
	});

	test('an event the app made itself is left alone', () => {
		const { win } = fakeWindow();
		installZoomCoordinates(() => 1.25, win);
		expect(Object.assign(new win.MouseEvent(), { isTrusted: false }).clientX).toBe(250);
	});

	test('a browser whose boxes are already in page pixels keeps them', () => {
		const { win } = fakeWindow();
		installZoomCoordinates(() => 1.25, win, false);
		expect(new win.Element().getBoundingClientRect().x).toBe(125);
		expect(new win.MouseEvent().clientX).toBe(200);
	});
});
