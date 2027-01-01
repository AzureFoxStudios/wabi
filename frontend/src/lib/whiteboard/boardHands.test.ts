import { beforeEach, describe, expect, test } from 'bun:test';
import { get } from 'svelte/store';
import { createHands, isEraserEnd, penSeen, setFingersDraw } from './boardHands';

let time = 0;
const finger = (pointerId: number, isPrimary = false) => ({ pointerType: 'touch', pointerId, isPrimary });
const pen = { pointerType: 'pen', pointerId: 9, isPrimary: true }, mouse = { pointerType: 'mouse', pointerId: 1, isPrimary: true };

beforeEach(() => { time = 1000; penSeen.set(false); setFingersDraw(false); });

describe('who draws on a board', () => {
	test('fingers, until a pen was there, and again when somebody wants it', () => {
		const hands = createHands(() => time);
		expect(hands.pressed(finger(1, true))).toBe(true);
		expect(hands.onlyMoves(finger(1), true)).toBe(false);
		hands.left(finger(1));
		expect(hands.pressed(pen)).toBe(false);
		expect(get(penSeen)).toBe(true);
		expect(hands.onlyMoves(finger(1), true)).toBe(true);
		expect(hands.onlyMoves(finger(1), false)).toBe(false);
		expect(hands.onlyMoves(pen, true)).toBe(false);
		expect(hands.onlyMoves(mouse, true)).toBe(false);
		setFingersDraw(true);
		expect(hands.onlyMoves(finger(1), true)).toBe(false);
	});

	test('the hand under the pen does nothing, whether it came first, with it, or just after', () => {
		const hands = createHands(() => time);
		hands.pressed(finger(1, true));
		expect(hands.resting()).toBe(false);
		hands.pressed(pen);
		expect(hands.pressed(finger(2))).toBe(false);
		hands.left(pen);
		time += 5000;
		// Lifted between two words, the hand still lies there.
		expect(hands.resting()).toBe(true);
		expect(hands.pressed(finger(3))).toBe(false);
		for (const one of [1, 2, 3]) hands.left(finger(one));
		expect(hands.resting()).toBe(false);
		hands.pressed(pen);
		hands.left(pen);
		time += 100;
		expect(hands.pressed(finger(4, true))).toBe(false);
		hands.left(finger(4));
		time += 1000;
		expect(hands.pressed(finger(5, true))).toBe(true);
	});

	test('a wheel works after a pen has written, and a finger nobody saw leaving is forgotten', () => {
		const hands = createHands(() => time);
		hands.pressed(pen);
		hands.left(pen);
		expect(hands.resting()).toBe(false);
		hands.pressed(finger(1, true));
		expect(hands.resting()).toBe(true);
		time += 1000;
		expect(hands.pressed(finger(2, true))).toBe(true);
		expect(hands.resting()).toBe(false);
	});

	test('the other end of a pen', () => {
		expect(isEraserEnd({ pointerType: 'pen', button: 5, buttons: 32 })).toBe(true);
		expect(isEraserEnd({ pointerType: 'pen', button: -1, buttons: 32 })).toBe(true);
		expect(isEraserEnd({ pointerType: 'pen', button: 0, buttons: 1 })).toBe(false);
		expect(isEraserEnd({ pointerType: 'mouse', button: 5, buttons: 32 })).toBe(false);
	});
});
