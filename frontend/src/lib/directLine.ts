/**
 * directLine.ts: a direct connection on a weak line. The voice stays on time, so the pictures give way.
 *
 * The browser makes a picture smaller by itself, but it never gives it up: some 30 kilobits a second stay. On one bar
 * of signal that is what the voice needs, and both come seconds late. So the pictures are held back there, and now and
 * then one is let go again to see whether the line carries it. `look` gets what the browser says about the connection,
 * every two seconds. No browser and no clock in here.
 */

/** In this order: the camera, a shared screen, and then the voice, at 32 and at 16 kilobits a second. The voice only
 *  where the browser does not make it smaller by itself. */
export const GIVES_WAY = ['camera', 'screen', 'voice-32', 'voice-16'] as const;
export type GivesWay = (typeof GIVES_WAY)[number];
const isPicture = (one: GivesWay) => one === 'camera' || one === 'screen';

export interface Way {
	/** Now, in ms. */
	at: number;
	/** The pair of addresses in use. Another one is another line. */
	pair: string;
	/** Kilobits a second that fit through from here to there, as far as the browser knows. */
	room: number | null;
	/** Ms there and back. */
	trip: number | null;
	/** Part of the voice that got lost lately, 0 to 1. */
	lost: number | null;
}

/** With less room than this a picture is a few blurred squares, and the voice has to wait for them. */
const TOO_LITTLE = 70;
/** So much, and a picture comes back soon. */
const ENOUGH = 90;
/** So much, and what this side sends is not why an answer comes late. */
const PLENTY = 150;
/** An answer takes so much longer than on the quiet moments of this line, in ms. */
const LATE_MS = 700;
const LOST = 0.15;
const LOOKS = 2;
/** What was held back shows after a while: the line has to send first what waits in it. */
const SHOWS_AFTER_MS = 6_000;
/** So long the browser needs to find out how much room there is for a picture that just began. */
const SETTLES_MS = 8_000;
/** Held back again so soon: the line did not carry it. */
const HOLDS_AFTER_MS = 30_000;
const SOON_MS = 10_000;
const FIRST_TRY_MS = 30_000;
const LONGEST_MS = 300_000;
/** The quiet time of a line is forgotten after one to two of these. */
const QUIET_FOR_MS = 60_000;

export class DirectLine {
	/** What is held back now, in the order it was. */
	readonly held: GivesWay[] = [];
	private pair = '';
	private quietNow = Infinity;
	private quietBefore = Infinity;
	private quietSince = -Infinity;
	private going: GivesWay[] = [];
	private strained = 0;
	private calm = 0;
	private begunAt = -Infinity;
	private heldAt = -Infinity;
	private failed = false;
	private wait = FIRST_TRY_MS;

	/** `sends`: what goes over this line now and could give way. Says whether `held` changed. */
	look(way: Way, sends: readonly GivesWay[]): boolean {
		const before = this.held.join();
		for (const one of this.held.filter((one) => !sends.includes(one))) this.held.splice(this.held.indexOf(one), 1);
		const going = GIVES_WAY.filter((one) => sends.includes(one) && !this.held.includes(one));
		if (going.some((one) => isPicture(one) && !this.going.includes(one))) this.begunAt = way.at;

		const strained = this.isStrained(way, going);
		this.strained = strained ? this.strained + 1 : 0;
		this.calm = strained ? 0 : this.calm + 1;
		if (this.strained >= LOOKS && going.length && way.at - this.heldAt >= SHOWS_AFTER_MS) this.holdBack(way, going);
		else if (this.calm >= LOOKS && this.held.length && this.mayTry(way)) this.letGo(way);
		this.going = GIVES_WAY.filter((one) => sends.includes(one) && !this.held.includes(one));
		return this.held.join() !== before;
	}

	private isStrained(way: Way, going: GivesWay[]): boolean {
		const late = way.trip !== null && way.trip - this.quiet(way) > LATE_MS;
		const lossy = way.lost !== null && way.lost > LOST;
		const room = way.room ?? 0;
		// Without a picture the browser does not find out how much would fit through.
		const short = way.room !== null && room < TOO_LITTLE && going.some(isPicture) && way.at - this.begunAt >= SETTLES_MS;
		return short || ((late || lossy) && room < PLENTY);
	}

	private holdBack(way: Way, going: GivesWay[]): void {
		// The voice gets small at once and comes back in two steps.
		this.held.push(...(isPicture(going[0]) ? going.slice(0, 1) : going));
		this.failed = way.at - this.begunAt < HOLDS_AFTER_MS;
		this.wait = this.failed ? Math.min(LONGEST_MS, this.wait * 2) : FIRST_TRY_MS;
		this.heldAt = way.at;
		this.strained = 0;
	}

	private mayTry(way: Way): boolean {
		const next = this.held[this.held.length - 1], since = way.at - Math.max(this.heldAt, this.begunAt);
		if (isPicture(next) && way.room !== null && way.room >= ENOUGH && !this.failed) return since >= SOON_MS;
		return since >= this.wait;
	}

	private letGo(way: Way): void {
		this.held.pop();
		this.begunAt = way.at;
		this.calm = 0;
	}

	/** How long an answer takes when nothing waits in the line. */
	private quiet(way: Way): number {
		if (way.pair !== this.pair) Object.assign(this, { pair: way.pair, quietNow: Infinity, quietBefore: Infinity, quietSince: way.at });
		if (way.at - this.quietSince > QUIET_FOR_MS) Object.assign(this, { quietBefore: this.quietNow, quietNow: Infinity, quietSince: way.at });
		this.quietNow = Math.min(this.quietNow, way.trip ?? Infinity);
		return Math.min(this.quietNow, this.quietBefore);
	}
}
