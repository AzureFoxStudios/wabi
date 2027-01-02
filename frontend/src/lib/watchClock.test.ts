import { expect, test } from 'bun:test';
import { CATCH_UP_SEC, needsCatchUp, positionAt } from './watchClock';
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

test('catch-up is needed only past 0.7 seconds', () => {
	expect(needsCatchUp(10, 10.5)).toBe(false);
	expect(needsCatchUp(10, 10 + CATCH_UP_SEC + 0.01)).toBe(true);
});

test('only a YouTube id of eleven characters is taken from a link', () => {
	expect(youtubeIdFrom('dQw4w9wgGcQ')).toBe('dQw4w9wgGcQ');
	expect(youtubeIdFrom('https://youtu.be/dQw4w9wgGcQ')).toBe('dQw4w9wgGcQ');
	expect(youtubeIdFrom('https://www.youtube.com/watch?v=dQw4w9wgGcQ')).toBe('dQw4w9wgGcQ');
	expect(youtubeIdFrom('https://www.youtube-nocookie.com/embed/dQw4w9wgGcQ')).toBe('dQw4w9wgGcQ');
	expect(youtubeIdFrom('https://example.com/watch?v=dQw4w9wgGcQ')).toBe(null);
	expect(youtubeIdFrom('https://www.youtube.com/watch?v=short')).toBe(null);
});
