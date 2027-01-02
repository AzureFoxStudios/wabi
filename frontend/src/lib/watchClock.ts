/** The server keeps "position X at moment T, playing or not". Clients compute the rest. */

export type WatchClock = {
	positionSec: number;
	atMs: number;
	playing: boolean;
	serverTimeMs: number;
};

/** Half the shortest round trip, taken off the event's travel. */
export type ClockGuess = {
	offsetMs: number;
	rttMs: number;
};

export function betterGuess(current: ClockGuess | null, sentAt: number, serverTimeMs: number, receivedAt: number): ClockGuess {
	const rttMs = Math.max(0, receivedAt - sentAt);
	const offsetMs = serverTimeMs + rttMs / 2 - receivedAt;
	if (!current || rttMs < current.rttMs) return { offsetMs, rttMs };
	return current;
}

export function serverNow(clock: WatchClock, localNow: number, receivedAt: number, guess?: ClockGuess | null): number {
	if (guess) return localNow + guess.offsetMs;
	return clock.serverTimeMs + (localNow - receivedAt);
}

export function positionAt(clock: WatchClock, localNow: number, receivedAt: number, guess?: ClockGuess | null): number {
	if (!clock.playing) return Math.max(0, clock.positionSec);
	const elapsed = (serverNow(clock, localNow, receivedAt, guess) - clock.atMs) / 1000;
	return Math.max(0, clock.positionSec + elapsed);
}

export const CATCH_UP_SEC = 0.3;
export const JUMP_SEC = 2;
export const SETTLED_SEC = 0.1;

export function drift(playerSec: number, sharedSec: number): number {
	return playerSec - sharedSec;
}

export function needsCatchUp(playerSec: number, sharedSec: number): boolean {
	return Math.abs(playerSec - sharedSec) > CATCH_UP_SEC;
}

export function nextJumpWaitMs(tries: number): number {
	if (tries <= 0) return 0;
	if (tries === 1) return 3_000;
	if (tries === 2) return 6_000;
	return 12_000;
}

export function playbackRateFor(playerSec: number, sharedSec: number): number {
	const gap = sharedSec - playerSec;
	if (Math.abs(gap) < SETTLED_SEC) return 1;
	if (gap > 0) return 1.25;
	return 0.75;
}
