/**
 * What people hear and see in a call over the server when a line is weak: whole calls in made-up time (`test/madeUpCall.ts`).
 * "Late" is what the line itself does not explain. The limits have room above what came out when this was written, and are
 * far below what it was before the picture gave way to the voice: one bar of signal meant words 8 to 12 seconds late.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { callOf, FLORIDA, go, GOOD, hangUp, madeUpTime, ONE_BAR, realTime } from '../../test/madeUpCall';

beforeAll(madeUpTime);
afterEach(() => { expect(hangUp()).toBe(0); });
afterAll(realTime);

describe('a call over the server', () => {
	test('on good lines it is the whole picture, near and far', async () => {
		for (const delay of [30, 125]) {
			const { ann, ben } = callOf({ ann: { delay }, ben: {} });
			await ann.shows('camera');
			await ben.shows('screen');
			go(10);
			const call = go(40), camera = call.sees(ben, ann), screen = call.sees(ann, ben, 'screen');
			expect(camera).toMatchObject({ wide: 640 });
			expect(camera.perSecond).toBeGreaterThan(21);
			expect(screen).toMatchObject({ wide: 1280 });
			expect(screen.perSecond).toBeGreaterThan(9);
			expect(Math.max(camera.without, screen.without)).toBeLessThan(1_500);
			for (const one of [ann, ben]) expect(call.hears(one)).toMatchObject({ mostly: 0, missed: 0 });
			hangUp();
		}
	});

	test.each([1, 1001, 2001])('from Thailand to Florida the picture stays whole although packets get lost, and a shared screen moves (dice %i)', async (dice) => {
		const { ann, ben } = callOf({ ann: FLORIDA, ben: {} }, { dice });
		await ann.shows('camera');
		await ben.shows('camera');
		go(20);
		const cameras = go(60);
		expect(cameras.sees(ben, ann)).toMatchObject({ wide: 640 });
		expect(cameras.sees(ben, ann).perSecond).toBeGreaterThan(12);
		expect(cameras.sees(ann, ben).perSecond).toBeGreaterThan(20);
		ann.hides('camera');
		await ann.shows('screen');
		go(20);
		const screen = go(60);
		expect(screen.sees(ben, ann, 'screen').perSecond).toBeGreaterThan(4);
		expect(screen.sees(ben, ann, 'screen').without).toBeLessThan(6_000);
		for (const call of [cameras, screen]) for (const one of [ann, ben]) {
			expect(call.hears(one).most).toBeLessThan(400); // a lost packet costs the voice the way there and back
			expect(call.hears(one).missed).toBe(0);
		}
	});

	test.each([1, 1001, 2001])('with one bar of signal the two hear every word in good time, and are told that the picture gives way (dice %i)', async (dice) => {
		const { ann, ben } = callOf({ ann: ONE_BAR, ben: {} }, { dice });
		await ann.shows('camera');
		await ben.shows('camera');
		expect(go(20).hears(ann).mostly).toBeLessThan(1_500);
		const call = go(90);
		for (const one of [ann, ben]) {
			const { mostly, oneInTwenty, most, missed } = call.hears(one);
			expect(mostly).toBeLessThan(150);
			expect(oneInTwenty).toBeLessThan(800);
			expect(most).toBeLessThan(2_000);
			expect(missed).toBe(0);
		}
		expect(['small', 'still', 'off']).toContain(ann.word('camera')!);
	});

	test('a line that gets weak: after half a minute the voices are in good time again, and the picture comes back with the line', async () => {
		const { ann, ben } = callOf({ ann: {}, ben: {} });
		await ann.shows('camera');
		await ben.shows('camera');
		go(30);
		ann.up.change(50);
		ann.down.change(100);
		go(30);
		const weak = go(60);
		for (const one of [ann, ben]) {
			expect(weak.hears(one).mostly).toBeLessThan(150);
			expect(weak.hears(one).most).toBeLessThan(1_500);
			expect(weak.hears(one).missed).toBe(0);
		}
		ann.up.change(GOOD);
		ann.down.change(GOOD);
		go(40);
		const good = go(30);
		for (const [who, whom] of [[ann, ben], [ben, ann]]) {
			expect(good.sees(who, whom)).toMatchObject({ wide: 640 });
			expect(good.sees(who, whom).perSecond).toBeGreaterThan(21);
			expect(who.word('camera')).toBeNull();
		}
	});

	test('with a weak way out the picture gets smaller, and the voice stays', async () => {
		for (const [up, atLeast] of [[400, 8], [240, 3]]) {
			const { ann, ben } = callOf({ ann: { up }, ben: {} });
			await ann.shows('camera');
			go(20);
			const call = go(60);
			expect(call.sees(ben, ann).perSecond).toBeGreaterThan(atLeast);
			expect(call.hears(ben).most).toBeLessThan(500);
			hangUp();
		}
	});

	test('nothing gets through for ten seconds: a moment later all of it is as before', async () => {
		const { ann, ben } = callOf({ ann: {}, ben: {} });
		await ann.shows('camera');
		go(30);
		ann.up.change(0);
		go(10);
		expect(ben.word('camera', ann)).toBe('gone');
		ann.up.change(GOOD);
		go(5);
		const call = go(10);
		expect(call.sees(ben, ann).perSecond).toBeGreaterThan(21);
		expect(call.hears(ben).most).toBeLessThan(50);
		expect(ben.word('camera', ann)).toBeNull();
	});

	test('in a room one weak line is no matter for the others: they keep the whole picture, and the weak one hears', async () => {
		for (const weak of [ONE_BAR, { down: 600, delay: 60 }]) {
			const { ann, ben, cat } = callOf({ ann: weak, ben: {}, cat: {} });
			await ben.shows('camera');
			await cat.shows('camera');
			go(20);
			const call = go(60);
			expect(call.sees(cat, ben)).toMatchObject({ wide: 640 });
			expect(call.sees(cat, ben).perSecond).toBeGreaterThan(20);
			expect(call.hears(ann).mostly).toBeLessThan(150);
			expect(call.hears(ann).oneInTwenty).toBeLessThan(1_000);
			expect(call.hears(ann).missed).toBe(0);
			expect(ann.word('view')).toBe('off');
			hangUp();
		}
	});

	test('a server that cannot leave pictures out: in a room they get smaller for everybody, but nobody loses them', async () => {
		const { ann, ben, cat } = callOf({ ann: { down: 600, delay: 60 }, ben: {}, cat: {} }, { serverLeavesOut: false });
		await ben.shows('camera');
		await cat.shows('camera');
		go(20);
		const call = go(60);
		expect(call.sees(cat, ben).perSecond).toBeGreaterThan(4);
		expect(call.sees(ann, ben).perSecond).toBeGreaterThan(4);
		expect(call.hears(ann).mostly).toBeLessThan(150);
		expect(call.hears(ann).missed).toBe(0);
	});

	test('the other one has an older app that sends whatever it wants: the server leaves the picture out, and the voice is there', async () => {
		const { ann, ben } = callOf({ ann: { down: 400, delay: 60 }, ben: { older: true } });
		await ben.shows('camera');
		go(20);
		const call = go(280); // now and then it is tried again, and each time the words are late for a moment
		expect(call.hears(ann).mostly).toBeLessThan(150);
		expect(call.hears(ann).oneInTwenty).toBeLessThan(1_000);
		expect(ann.word('view')).toBe('off');
	});

	test('a shared screen with sound on a line that carries both: it moves, and the voice does not wait for it', async () => {
		const { ann, ben } = callOf({ ann: { up: 600, delay: 60 }, ben: {} });
		await ann.shows('screen', { sound: true });
		go(20);
		const call = go(180);
		expect(call.sees(ben, ann, 'screen').perSecond).toBeGreaterThan(1.5);
		expect(call.hears(ben).most).toBeLessThan(600);
		expect(ann.plays).toBe('on');
	});
});
