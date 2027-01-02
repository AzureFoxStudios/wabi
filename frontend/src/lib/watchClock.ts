/**
 * The server keeps "position X at moment T, playing or not" and never counts on. What second it
 * is now is worked out here, from the server's own time.
 */
export type WatchItem = { id: string; videoId: string; title: string; addedBy: string; addedByName: string };
export type WatchControl = 'everybody' | 'starter' | 'vote';
export type WatchAction = 'play' | 'pause' | 'seek' | 'skip' | 'mode';
export type WatchVote = {
	id: number;
	action: WatchAction;
	positionSec: number | null;
	mode: WatchControl | null;
	by: string;
	byName: string;
	yes: number;
	needed: number;
};
/** As the server writes it (`WatchRoom::state` in watch_together.rs; both read the same example). */
export type WatchRoom = {
	channelId: string;
	rev: number;
	current: WatchItem | null;
	queue: WatchItem[];
	positionSec: number;
	atMs: number;
	playing: boolean;
	serverTimeMs: number;
	control: WatchControl;
	starterId: string | null;
	starterName: string;
	hostId: string | null;
	viewers: { userId: string; username: string }[];
	vote: WatchVote | null;
};
type WatchClock = Pick<WatchRoom, 'positionSec' | 'atMs' | 'playing' | 'serverTimeMs'>;

/** How far the server's clock is from this device's, and the round trip that told it. */
export type ClockGuess = { offsetMs: number; rttMs: number };

/**
 * The quickest answer is the most exact one: it can be wrong by half its way at most. When two
 * answers can't both be true, a clock was set in between, and the newer one counts.
 */
export function betterGuess(current: ClockGuess | null, sentAt: number, serverTimeMs: number, receivedAt: number): ClockGuess {
	const rttMs = Math.max(0, receivedAt - sentAt);
	const guess = { offsetMs: serverTimeMs + rttMs / 2 - receivedAt, rttMs };
	if (!current || rttMs <= current.rttMs) return guess;
	return Math.abs(guess.offsetMs - current.offsetMs) > (rttMs + current.rttMs) / 2 + 20 ? guess : current;
}

/** The second everybody is at. `receivedAt` (when the state came) stands in until the server's clock is known. */
export function positionAt(clock: WatchClock, localNow: number, receivedAt: number, guess: ClockGuess | null = null): number {
	if (!clock.playing) return Math.max(0, clock.positionSec);
	const serverNow = guess ? localNow + guess.offsetMs : clock.serverTimeMs + (localNow - receivedAt);
	return Math.max(0, clock.positionSec + (serverNow - clock.atMs) / 1000);
}

/** 754 → "12:34", 3754 → "1:02:34". */
export function clockText(seconds: number): string {
	const whole = Math.max(0, Math.floor(Number.isFinite(seconds) ? seconds : 0));
	const [h, m, s] = [Math.floor(whole / 3600), Math.floor(whole / 60) % 60, String(whole % 60).padStart(2, '0')];
	return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
}

/** Whether a press of this person is done at once, and not asked of the others or refused. */
export const controls = (room: WatchRoom, who: string): boolean => room.control === 'everybody' || (room.control === 'starter' && room.starterId === who);

/** What the room will be once the server has heard it, so that a press is felt on a slow line too. */
export function afterPress(room: WatchRoom, action: WatchAction, at: number, serverNow: number): WatchRoom {
	if (action === 'play') return { ...room, playing: true, positionSec: at, atMs: serverNow };
	if (action === 'pause') return { ...room, playing: false, positionSec: at, atMs: serverNow };
	if (action === 'seek') return { ...room, positionSec: at, atMs: serverNow };
	return room;
}
