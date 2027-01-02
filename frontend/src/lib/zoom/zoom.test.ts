import { describe, expect, test } from 'bun:test';
import { wheelFactor, zoomGestures, zoomKey, type ZoomGestures } from './gestures';
import { keptInSight, stepped, type Room, type Step, type View } from './view';

const limits = { least: 1, most: 8 };

describe('the view', () => {
	test('the spot under the hand stays under the hand', () => {
		const view: View = { scale: 2, x: -100, y: 40 };
		const next = stepped(view, { factor: 1.5, from: { x: 300, y: 200 }, to: { x: 310, y: 190 } }, limits);
		expect(next.scale).toBe(3);
		// The same place of the thing, before and after.
		expect((310 - next.x) / next.scale).toBeCloseTo((300 - view.x) / view.scale);
		expect((190 - next.y) / next.scale).toBeCloseTo((200 - view.y) / view.scale);
	});
	test('at the limit it moves and does not grow', () => {
		expect(stepped({ scale: 8, x: 0, y: 0 }, { factor: 2, from: { x: 50, y: 50 }, to: { x: 60, y: 50 } }, limits)).toEqual({ scale: 8, x: 10, y: 0 });
	});
	const room: Room = { width: 800, height: 600, rest: { x: 200, y: 0, width: 400, height: 600 } };
	test('no gap opens at an edge', () => {
		expect(keptInSight({ scale: 4, x: 90, y: -5000 }, room)).toEqual({ scale: 4, x: 0, y: 600 - 2400 });
	});
	test('the side that still fits stays in the middle', () => {
		expect(keptInSight({ scale: 1.5, x: -70, y: -100 }, room)).toEqual({ scale: 1.5, x: 100, y: -100 });
	});
	test('the whole thing stands where it stood', () => {
		expect(keptInSight({ scale: 1, x: 33, y: 44 }, room)).toEqual({ scale: 1, x: 200, y: 0 });
	});
});

describe('wheel and keys', () => {
	test('forward is closer, a line counts like many pixels, one turn never jumps', () => {
		expect(wheelFactor({ deltaY: -100, deltaMode: 0, ctrlKey: false })).toBeCloseTo(1.197, 2);
		expect(wheelFactor({ deltaY: 3, deltaMode: 1, ctrlKey: false })).toBeLessThan(0.85);
		expect(wheelFactor({ deltaY: -9000, deltaMode: 0, ctrlKey: true })).toBeLessThan(1.3);
	});
	const key = (key: string, more = {}) => zoomKey({ key, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, ...more });
	test('plain arrows and the browser\'s own shortcuts are left alone', () => {
		expect([key('+'), key('='), key('-'), key('0')]).toEqual(['in', 'in', 'out', 'whole']);
		expect([key('+', { ctrlKey: true }), key('ArrowLeft'), key('a'), key('toString', { shiftKey: true })]).toEqual([null, null, null, null]);
		expect(key('ArrowLeft', { shiftKey: true })).toEqual({ x: 1, y: 0 });
	});
});

/** A frame at 10, 20 on the page, with everything `zoomGestures` asks of one. */
class Frame extends EventTarget {
	style = { touchAction: '' };
	getBoundingClientRect() { return { left: 10, top: 20 }; }
	setPointerCapture() {}
	contains() { return true; }
}
function hand(options: Partial<ZoomGestures> = {}) {
	const frame = new Frame();
	const steps: Step[] = [], presses: number[] = [], doubles: unknown[] = [];
	const action = zoomGestures(frame as unknown as HTMLElement, {
		onstep: (step) => steps.push(step),
		onpress: (event) => { const place = event.clientX; return () => { presses.push(place); }; },
		ondouble: (at) => doubles.push(at),
		...options
	});
	const send = (type: string, x: number, y: number, more: object = {}) => {
		const event = Object.assign(new Event(type, { cancelable: true, bubbles: true }), { clientX: x, clientY: y, button: 0, buttons: 1, detail: 1, pointerId: 1, isPrimary: true, pointerType: 'mouse', ...more });
		frame.dispatchEvent(event);
		return event;
	};
	const finger = (type: string, id: number, x: number, y: number) => send(type, x, y, { pointerId: id, isPrimary: id === 1, pointerType: 'touch' });
	const tap = (x: number, y: number) => { finger('pointerdown', 1, x, y); finger('pointerup', 1, x, y); send('click', x, y); };
	return { frame, action, steps, presses, doubles, send, finger, tap };
}
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('the hand', () => {
	test('a mouse press counts at once, a drag moves and is no press', () => {
		const { send, steps, presses } = hand();
		send('pointerdown', 100, 100); send('pointermove', 102, 100); send('pointerup', 102, 100); send('click', 102, 100);
		expect(presses).toEqual([102]);
		expect(steps).toEqual([]);
		send('pointerdown', 100, 100); send('pointermove', 130, 100); send('pointermove', 140, 105); send('pointerup', 140, 105); send('click', 140, 105);
		expect(presses).toEqual([102]);
		expect(steps).toEqual([
			{ factor: 1, from: { x: 90, y: 80 }, to: { x: 120, y: 80 } },
			{ factor: 1, from: { x: 120, y: 80 }, to: { x: 130, y: 85 } }
		]);
	});
	test('where nothing can be dragged a shaky press is still a press', () => {
		const { send, steps, presses } = hand({ drag: () => false });
		send('pointerdown', 100, 100); send('pointermove', 112, 100); send('pointerup', 112, 100); send('click', 112, 100);
		expect([presses, steps]).toEqual([[112], []]);
	});
	test('what a finger pressed is settled at once, and counts once it is no double tap', async () => {
		let at = 0;
		const counted: number[] = [];
		const { tap } = hand({ onpress: (event) => { const place = event.clientX - at; return () => { counted.push(place); }; } });
		tap(50, 60);
		at = 40; // the picture moved on meanwhile
		await wait(380);
		expect(counted).toEqual([50]);
	});
	test('a pen that draws is left alone, also between two fingers', () => {
		const { send, finger, frame, steps } = hand({ takes: (event) => event.pointerType !== 'pen' });
		const heard: string[] = [];
		for (const type of ['pointerdown', 'pointermove', 'pointerup']) frame.addEventListener(type, () => heard.push(type));
		const pen = { pointerId: 9, pointerType: 'pen' };
		finger('pointerdown', 1, 110, 120);
		finger('pointerdown', 2, 210, 120);
		heard.length = 0;
		send('pointerdown', 50, 50, pen); send('pointermove', 90, 90, pen); send('pointerup', 90, 90, pen);
		expect([heard, steps]).toEqual([['pointerdown', 'pointermove', 'pointerup'], []]);
		finger('pointermove', 2, 310, 120);
		expect(steps.length).toBe(1);
	});
	test('the click of one that does not belong here is no press either', async () => {
		const { send, tap, presses, doubles } = hand({ takes: (event) => event.pointerId !== 7 });
		const palm = { pointerId: 7, pointerType: 'touch', isPrimary: false };
		send('pointerdown', 50, 50, palm); send('pointerup', 50, 50, palm); send('click', 50, 50, palm);
		tap(200, 200);
		send('pointerdown', 200, 200, palm); send('pointerup', 200, 200, palm); send('click', 200, 200, palm);
		await wait(380);
		expect([presses, doubles]).toEqual([[200], []]);
	});
	test('a whole picture can still be dragged out of the page, a close one moves', () => {
		let close = false;
		const { send } = hand({ drag: () => close });
		send('pointerdown', 100, 100);
		expect(send('dragstart', 100, 100).defaultPrevented).toBe(false);
		send('pointercancel', 100, 100);
		close = true;
		send('pointerdown', 100, 100);
		expect(send('dragstart', 100, 100).defaultPrevented).toBe(true);
	});
	test('taken over by something else, a drag ends', () => {
		const { send, steps } = hand();
		send('pointerdown', 100, 100); send('pointermove', 130, 100);
		send('lostpointercapture', 130, 100);
		send('pointermove', 160, 100);
		expect(steps.length).toBe(1);
	});
	test('a key press is not taken for the end of a drag', () => {
		const { send, frame } = hand();
		let heard = 0;
		frame.addEventListener('click', () => heard++);
		send('pointerdown', 100, 100); send('pointermove', 160, 100); send('pointerup', 160, 100);
		send('click', 0, 0, { detail: 0 });
		expect(heard).toBe(1);
	});
	test('one tap is a press after a moment, two are a double press and nothing else', async () => {
		const { tap, send, presses, doubles } = hand();
		tap(50, 60);
		expect(presses).toEqual([]);
		await wait(380);
		expect(presses).toEqual([50]);
		tap(200, 200); tap(206, 198);
		await wait(380);
		expect(presses).toEqual([50]);
		expect(doubles).toEqual([{ x: 196, y: 178 }]);
		// A browser that counts the taps itself can keep the first of two for itself.
		send('click', 60, 70, { detail: 2 });
		await wait(380);
		expect([doubles.length, presses]).toEqual([2, [50]]);
	});
	test('two fingers zoom around their middle and move, and nobody else hears of it', () => {
		let off = 0;
		const { finger, send, frame, steps, presses } = hand({ ontwo: () => off++ });
		const heard: string[] = [];
		for (const type of ['pointerdown', 'pointermove', 'pointerup', 'click']) frame.addEventListener(type, () => heard.push(type));
		finger('pointerdown', 1, 110, 120);
		finger('pointerdown', 2, 210, 120);
		finger('pointermove', 2, 310, 120);
		expect(off).toBe(1);
		expect(steps).toEqual([{ factor: 2, from: { x: 150, y: 100 }, to: { x: 200, y: 100 } }]);
		// The one that stays goes on moving.
		finger('pointerup', 2, 310, 120);
		finger('pointermove', 1, 130, 125);
		expect(steps[1]).toEqual({ factor: 1, from: { x: 100, y: 100 }, to: { x: 120, y: 105 } });
		finger('pointerup', 1, 130, 125);
		send('click', 130, 125);
		expect(heard).toEqual(['pointerdown']);
		expect(presses).toEqual([]);
	});
	test('a finger nobody saw leaving does not make the next one the second', () => {
		const { finger, steps } = hand({ drag: () => false });
		finger('pointerdown', 1, 100, 100);
		finger('pointerdown', 1, 300, 300);
		finger('pointermove', 1, 340, 300);
		expect(steps).toEqual([]);
	});
	test('the wheel moves a board and zooms it with Ctrl', () => {
		const { send, steps } = hand({ wheel: 'move' });
		const event = send('wheel', 110, 120, { deltaX: 5, deltaY: 30, deltaMode: 0, ctrlKey: false });
		send('wheel', 110, 120, { deltaX: 0, deltaY: -10, deltaMode: 0, ctrlKey: true });
		expect(event.defaultPrevented).toBe(true);
		expect(steps[0]).toEqual({ factor: 1, from: { x: 100, y: 100 }, to: { x: 95, y: 70 } });
		expect(steps[1].factor).toBeCloseTo(Math.exp(0.1));
		expect(steps[1].to).toEqual(steps[1].from);
	});
	test('gone, it gives the frame back', () => {
		const { action, frame, send, steps } = hand();
		expect(frame.style.touchAction).toBe('none');
		action.destroy();
		send('pointerdown', 1, 1); send('pointermove', 90, 90); send('wheel', 1, 1, { deltaY: 9, deltaMode: 0 });
		expect([frame.style.touchAction, steps]).toEqual(['', []]);
	});
});
