import { afterEach, beforeEach, expect, jest, test } from 'bun:test';
import { FRAME_CHECK_MS, watchCameraFrames } from './cameraFrames';

beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

test('a camera that stops sending pictures is still after two checks, and back at the first new one', () => {
	let frames = 0;
	const said: boolean[] = [];
	const stop = watchCameraFrames({ getVideoPlaybackQuality: () => ({ totalVideoFrames: frames }) as VideoPlaybackQuality }, (still) => said.push(still));
	const check = (more: number) => { frames += more; jest.advanceTimersByTime(FRAME_CHECK_MS); };
	check(30); check(30); check(0);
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
