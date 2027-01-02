/** The server keeps "position X at moment T, playing or not". Clients compute the rest. */

export type WatchClock = {
	positionSec: number;
	atMs: number;
	playing: boolean;
	serverTimeMs: number;
};

/** Local time plus the offset measured when the last state arrived. */
export function serverNow(clock: WatchClock, localNow: number, receivedAt: number): number {
	return clock.serverTimeMs + (localNow - receivedAt);
}

export function positionAt(clock: WatchClock, localNow: number, receivedAt: number): number {
	if (!clock.playing) return Math.max(0, clock.positionSec);
	const elapsed = (serverNow(clock, localNow, receivedAt) - clock.atMs) / 1000;
	return Math.max(0, clock.positionSec + elapsed);
}

/** Seek when the player is more than this far from the shared second. */
export const CATCH_UP_SEC = 0.7;

export function needsCatchUp(playerSec: number, sharedSec: number): boolean {
	return Math.abs(playerSec - sharedSec) > CATCH_UP_SEC;
}

