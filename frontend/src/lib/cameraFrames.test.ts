import { afterEach, beforeEach, expect, jest, test } from 'bun:test';
import { FRAME_CHECK_MS, watchCameraFrames } from './cameraFrames';

beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

type Way = 'counts, as Chrome' | 'counts nothing but tells the next picture, as Firefox' | 'neither';

/** Somebody's camera on the screen; `check(3)`: three more pictures until the next look. */
function camera(way: Way) {
	let frames = 0;
	let wanted: Array<() => void> = [];
	const said: boolean[] = [];
	const video = {
		getVideoPlaybackQuality: () => ({ totalVideoFrames: way === 'counts, as Chrome' ? frames : 0 }) as VideoPlaybackQuality,
		...(way !== 'neither' && { requestVideoFrameCallback: (call: () => void) => wanted.push(call) })
	};
	const stop = watchCameraFrames(video as unknown as HTMLVideoElement, (still) => said.push(still));
	const check = (more: number) => {
		for (; more; more--) {
			frames += 1;
			const now = wanted;
			wanted = [];
			for (const call of now) call();
		}
		jest.advanceTimersByTime(FRAME_CHECK_MS);
	};
	return { said, stop, check, waiting: () => wanted.length };
}

for (const way of ['counts, as Chrome', 'counts nothing but tells the next picture, as Firefox'] as const) {
	test(`a camera that stops sending pictures is still after two checks, and back at the first new one (the browser ${way})`, () => {
		const { said, stop, check } = camera(way);
		check(30); check(30); check(30); check(30); check(0);
		expect(said).toEqual([]);
		check(0);
		expect(said).toEqual([true]);
		check(0);
		expect(said).toEqual([true]);
		check(1);
		expect(said).toEqual([true, false]);
		stop();
		check(0); check(0); check(0);
		expect(said).toEqual([true, false]);
	});

	test(`a camera that never sent a picture is still (the browser ${way})`, () => {
		const { said, stop, check } = camera(way);
		check(0); check(0); check(0);
		expect(said).toEqual([true]);
		stop();
	});
}

test('a long time without a picture does not pile up questions', () => {
	const { stop, check, waiting } = camera('counts nothing but tells the next picture, as Firefox');
	for (let i = 0; i < 50; i++) check(0);
	expect(waiting()).toBe(1);
	stop();
});

test('a browser that neither counts pictures nor tells of one: the picture stays', () => {
	const { said, stop, check } = camera('neither');
	check(30); check(30); check(0); check(0); check(0);
	expect(said).toEqual([]);
	stop();
});
