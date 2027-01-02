import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { afterPress, betterGuess, clockText, controls, positionAt, type WatchRoom } from './watchClock';
import { youtubeIdFrom } from './watchId';

/** What the server really writes: `the_state_is_what_the_page_reads` in watch_together.rs compares it with its own. */
const room = JSON.parse(
	readFileSync(new URL('../../../core/crates/wabi-server/tests/fixtures/watch_state.json', import.meta.url), 'utf8')
) as WatchRoom;

test('who joins a minute in lands a minute in, not two', () => {
	expect([room.positionSec, room.serverTimeMs - room.atMs, room.playing]).toEqual([12.5, 60_000, true]);
	// The state has just come, and this device's clock is a year off.
	expect(positionAt(room, 5_000, 5_000)).toBe(72.5);
	expect(positionAt(room, 6_500, 5_000)).toBe(74);
	// The server's clock is known: the 80 ms the state was on its way count too.
	expect(positionAt(room, 5_000, 5_000, { offsetMs: 1_060_080 - 5_000, rttMs: 160 })).toBeCloseTo(72.58, 5);
});

test('paused is paused, and nothing is before the start', () => {
	expect(positionAt({ ...room, playing: false }, 90_000, 5_000)).toBe(12.5);
	expect(positionAt({ ...room, positionSec: 0, atMs: room.serverTimeMs + 800 }, 5_000, 5_000)).toBe(0);
});

test('the quickest answer counts, until a clock was set', () => {
	// The server is 1000 ms ahead; the way there took longer than the way back.
	const first = betterGuess(null, 0, 1_150, 200);
	expect(first).toEqual({ offsetMs: 1_050, rttMs: 200 });
	const quick = betterGuess(first, 1_000, 2_020, 1_040);
	expect(quick).toEqual({ offsetMs: 1_000, rttMs: 40 });
	expect(betterGuess(quick, 2_000, 3_250, 2_400)).toBe(quick);
	// An hour later somebody set this device's clock back by 5 seconds. Both can't be true.
	expect(betterGuess(quick, 3_000, 9_100, 3_200).offsetMs).toBe(6_000);
});

test('a press shows at once, and only where it counts at once', () => {
	expect(afterPress(room, 'pause', 30, 1_070_000)).toMatchObject({ playing: false, positionSec: 30, atMs: 1_070_000 });
	expect(afterPress(room, 'seek', 90, 1_070_000)).toMatchObject({ playing: true, positionSec: 90 });
	expect(afterPress(room, 'skip', 90, 1_070_000)).toBe(room);
	expect([controls(room, 'user-2'), controls({ ...room, control: 'starter' }, 'user-2'), controls({ ...room, control: 'starter' }, 'user-1'), controls({ ...room, control: 'vote' }, 'user-1')])
		.toEqual([true, false, true, false]);
});

test('the time reads as on any player', () => {
	expect([0, 9.9, 754, 3_754, Infinity].map(clockText)).toEqual(['0:00', '0:09', '12:34', '1:02:34', '0:00']);
});

test('only the id of a YouTube video is taken from a link', () => {
	for (const link of ['dQw4w9wgGcQ', ' https://youtu.be/dQw4w9wgGcQ?t=40 ', 'https://www.youtube.com/watch?list=x&v=dQw4w9wgGcQ', 'https://m.youtube.com/shorts/dQw4w9wgGcQ', 'https://www.youtube-nocookie.com/embed/dQw4w9wgGcQ', 'youtube.com/watch?v=dQw4w9wgGcQ']) {
		expect([link, youtubeIdFrom(link)]).toEqual([link, 'dQw4w9wgGcQ']);
	}
	for (const link of ['', 'https://example.com/watch?v=dQw4w9wgGcQ', 'https://www.youtube.com/watch?v=short', 'https://notyoutube.com/watch?v=dQw4w9wgGcQ', 'https://www.youtube.com/@somebody']) {
		expect([link, youtubeIdFrom(link)]).toEqual([link, null]);
	}
});
