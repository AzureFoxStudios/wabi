/**
 * What people hear and see in a call over the server when a line is weak: whole calls in made-up time (`test/madeUpCall.ts`).
 * "Late" is what the line itself does not explain. The limits have room above what came out when this was written, and are
 * far below what it was before the picture gave way to the voice: one bar of signal meant words 8 to 12 seconds late.
 */
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';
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
			expect(most).toBeLessThan(3_000); // when more pictures are tried than the line takes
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
			expect(weak.hears(one).mostly).toBeLessThan(300); // 242 when this was written: the camera still sends a picture now and then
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

	test('another camera comes in place of this one: older apps are told to begin anew when it has another shape, and only then', async () => {
		const { ann, ben } = callOf({ ann: {}, ben: {} }), came = spyOn(ben.lane, 'handleRemoteEnvelope');
		const words = () => { const told = came.mock.calls.filter(([{ goesOn }]: any) => goesOn).length; came.mockClear(); return told; };
		await ann.shows('camera');
		go(10);
		words(); // it was small in the beginning
		for (const [upright, told] of [[false, 0], [true, 1], [true, 0], [false, 1]] as const) {
			await ann.shows('camera', { upright });
			expect(go(10).sees(ben, ann).perSecond).toBeGreaterThan(15);
			expect([upright, words()]).toEqual([upright, told]);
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
			expect(ann.word('pictures')).toBe('off');
			hangUp();
		}
	});

	test('whoever comes into a room on one bar of signal hears it soon, and reads why there are no pictures', async () => {
		const { ben, cat } = callOf({ ben: {}, cat: {} }, { shared: true });
		await ben.shows('camera');
		await cat.shows('camera');
		go(20);
		const ann = ben.brings(ONE_BAR); // two whole pictures are on their way to her before her app has said a word
		go(30);
		const call = go(60);
		expect(call.hears(ann).mostly).toBeLessThan(150);
		expect(call.hears(ann).missed).toBe(0);
		expect([ann.word('pictures'), ann.word('camera', ben), ann.word('camera', cat)]).toEqual(['off', 'off', 'off']);
		expect(call.sees(cat, ben)).toMatchObject({ wide: 640 });
	});

	test('a camera that goes on while somebody does without pictures has its word at once, although nothing of it comes', async () => {
		const { ann, ben } = callOf({ ann: ONE_BAR, ben: {}, cat: {} });
		go(20);
		expect(ann.word('pictures')).toBeNull();
		await ben.shows('camera');
		go(5);
		expect([ann.word('pictures'), ann.word('camera', ben)]).toEqual(['off', 'off']);
		ben.hides('camera');
		go(3);
		expect([ann.word('pictures'), ann.word('camera', ben)]).toEqual([null, null]);
	});

	test('in a room a line that stands still for a moment has all of its pictures back a few seconds later', async () => {
		const { ann, ben, cat } = callOf({ ann: { delay: 60 }, ben: {}, cat: {} });
		await ben.shows('camera');
		await cat.shows('screen');
		go(20);
		ann.down.change(0);
		go(1.5);
		ann.down.change(GOOD);
		go(8);
		const call = go(10);
		expect(call.sees(ann, ben).perSecond).toBeGreaterThan(20);
		expect(call.sees(ann, cat, 'screen').perSecond).toBeGreaterThan(8);
		expect([ann.word('pictures'), ann.word('cameras'), ann.word('camera', ben), ann.word('screen', cat)]).toEqual([null, null, null, null]);
	});

	test('whoever was silenced in a room of two is heard by nobody, so the server helps them', async () => {
		const { ann, ben } = callOf({ ann: { down: 240, delay: 60, listens: true }, ben: {} });
		await ben.shows('camera');
		go(20);
		const call = go(100);
		expect(call.hears(ann).mostly).toBeLessThan(150);
		expect(call.hears(ann).oneInTwenty).toBeLessThan(1_000);
		expect(ann.word('pictures')).toBe('off');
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
		expect(ann.word('pictures')).toBe('off');
	});

	test.each(['up', 'down'] as const)('when the way %s gets longer for good, both cameras are soon as they were, and so are the voices', async (way) => {
		for (const longer of [150, 300]) {
			const { ann, ben } = callOf({ ann: {}, ben: {} });
			await ann.shows('camera');
			await ben.shows('camera');
			go(20);
			ann[way].uneven = () => longer;
			go(30);
			const call = go(20);
			for (const [who, whom] of [[ann, ben], [ben, ann]]) {
				expect(call.sees(who, whom)).toMatchObject({ wide: 640 });
				expect(call.sees(who, whom).perSecond).toBeGreaterThan(20);
				expect(who.voice).toBe('full');
			}
			hangUp();
		}
	});

	test('somebody sends a big file while they talk: their words come late, but they come', async () => {
		const { ann, ben } = callOf({ ann: { up: 300, delay: 60 }, ben: {} });
		go(10);
		ann.up.alsoCarries(3);
		go(10);
		expect(go(120).hears(ben).missed).toBeLessThan(30);
	});

	// On the weaker of the two one picture of the page takes nearly two minutes, a small piece at a time, and a word waits for one of them.
	test.each([[100, 150], [50, 600]])('a page that stands still is shared with its sound, and there is no room for both (%i kbit/s): the words come within %i ms', async (up, within) => {
		const { ann, ben } = callOf({ ann: { up, delay: 60 }, ben: {} });
		await ann.shows('screen', { perSecond: 0, sound: true });
		go(20);
		const { mostly, oneInTwenty, missed } = go(80).hears(ben);
		expect(ann.plays).toBe('paused');
		expect(mostly).toBeLessThan(within);
		expect(oneInTwenty).toBeLessThan(1_000);
		expect(missed).toBe(0);
	});

	test('nothing gets through for a second while a film with its sound is shared in a room: the sound goes on', async () => {
		const { ann } = callOf({ ann: { delay: 60 }, ben: {}, cat: {} });
		await ann.shows('screen', { sound: true });
		go(20);
		for (let i = 0; i < 8; i++) {
			ann.up.change(0);
			go(1);
			ann.up.change(GOOD);
			go(1);
			expect(ann.plays).toBe('on');
			go(9 + i * 0.03);
		}
	});

	test('a page is shared with its sound when the line falls to one bar: the sound gives way, and half a minute later the words are there', async () => {
		const { ann, ben } = callOf({ ann: { delay: 60 }, ben: {} });
		await ann.shows('screen', { perSecond: 0, sound: true });
		go(30);
		expect(ann.plays).toBe('on');
		ann.up.change(50);
		ann.down.change(100);
		go(30);
		expect(ann.plays).toBe('paused');
		const { mostly, oneInTwenty } = go(90).hears(ben);
		expect(mostly).toBeLessThan(1_000);
		expect(oneInTwenty).toBeLessThan(3_000);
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
