import { expect, test } from 'bun:test';
import { betterGuess, needsCatchUp, nextJumpWaitMs, playbackRateFor, positionAt } from './watchClock';
import { youtubeIdFrom } from './watchId';

test('a paused clock stays at the stored second', () => {
	const clock = { positionSec: 12, atMs: 1_000, playing: false, serverTimeMs: 1_000 };
	expect(positionAt(clock, 5_000, 1_000)).toBe(12);
});

test('a playing clock advances with the server time', () => {
	const clock = { positionSec: 10, atMs: 10_000, playing: true, serverTimeMs: 10_000 };
	expect(positionAt(clock, 12_500, 10_000)).toBe(12.5);
});

test('a late joiner uses the offset from when the state arrived', () => {
	const clock = { positionSec: 4, atMs: 20_000, playing: true, serverTimeMs: 21_000 };
	// Local clock is 500 ms behind the server; 1.5 s later the shared second is 6.5.
	expect(positionAt(clock, 2_500, 1_000)).toBe(6.5);
});

test('the server JSON keeps position and moment together', () => {
	// The server sent position 60 at atMs 1_000, and serverTime 61_000.
	// Adding serverNow - atMs on top of a live position would land at 120.
	const clock = { positionSec: 60, atMs: 1_000, playing: true, serverTimeMs: 61_000 };
	expect(positionAt(clock, 5_000, 5_000)).toBe(120);
	expect(positionAt(clock, 5_000, 5_000)).not.toBe(180);
});

test('the shortest round trip wins the clock guess', () => {
	const first = betterGuess(null, 1_000, 1_080, 1_100);
	const slower = betterGuess(first, 2_000, 2_200, 2_400);
	const faster = betterGuess(slower, 3_000, 3_040, 3_050);
	expect(faster.rttMs).toBe(50);
	expect(faster.offsetMs).toBe(3_040 + 25 - 3_050);
});

test('small drift is left alone, larger drift changes the rate, a jump waits', () => {
	expect(needsCatchUp(10, 10.2)).toBe(false);
	expect(needsCatchUp(10, 10.4)).toBe(true);
	expect(playbackRateFor(10, 10.05)).toBe(1);
	expect(playbackRateFor(10, 11)).toBe(1.25);
	expect(playbackRateFor(11, 10)).toBe(0.75);
	expect(nextJumpWaitMs(1)).toBe(3_000);
	expect(nextJumpWaitMs(2)).toBe(6_000);
	expect(nextJumpWaitMs(3)).toBe(12_000);
});

test('only a YouTube id of eleven characters is taken from a link', () => {
	expect(youtubeIdFrom('dQw4w9wgGcQ')).toBe('dQw4w9wgGcQ');
	expect(youtubeIdFrom('https://youtu.be/dQw4w9wgGcQ')).toBe('dQw4w9wgGcQ');
	expect(youtubeIdFrom('https://www.youtube.com/watch?v=dQw4w9wgGcQ')).toBe('dQw4w9wgGcQ');
	expect(youtubeIdFrom('https://www.youtube-nocookie.com/embed/dQw4w9wgGcQ')).toBe('dQw4w9wgGcQ');
	expect(youtubeIdFrom('https://example.com/watch?v=dQw4w9wgGcQ')).toBe(null);
	expect(youtubeIdFrom('https://www.youtube.com/watch?v=short')).toBe(null);
});
