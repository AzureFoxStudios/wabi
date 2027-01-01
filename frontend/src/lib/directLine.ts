/**
 * directLine.ts: a direct connection on a weak line. The voice stays on time, so the pictures give way.
 *
 * The browser makes a picture smaller by itself, but it never gives it up: some 30 kilobits a second stay. On one bar
 * of signal that is what the voice needs, and both come seconds late. So the pictures are held back there, and now and
 * then one is let go again to see whether the line carries it. Not while the browser makes the voice smaller: a line that
 * hardly carries that has no room for a picture, and each try would cost half a minute of late words. The browser learns
 * from the voice how much fits, so somebody who says nothing for a minute gets a try all the same.
 *
 * How much room there is shows too late: until then every second of pictures costs seconds of waiting. So when the words
 * of the other one arrive in pieces, or the other one says so of the words from here, the pictures go at once.
 *
 * `look` gets what the browser says about the connection, every second. No browser and no clock in here.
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
	/** Part of what was heard of the other one since the last look that the browser had to make up, 0 to 1. Null while nobody can say. */
	madeUp?: number | null;
	/** The other one hears the words from here only in pieces. */
	tooMuch?: boolean;
	/** The browser gives the own voice less than it may take, or the other one's app asks for thin voices. */
	voiceSmall?: boolean;
	/** Nobody speaks here now. */
	silent?: boolean;
}

/** With so much made up, what the other one says comes in pieces. */
const PIECES = 0.5;
export const inPieces = ({ madeUp }: Way): boolean => (madeUp ?? 0) > PIECES;

/** With less room than this a picture is a few blurred squares, and the voice has to wait for them. */
const TOO_LITTLE = 70;
/** So much, and a picture comes back soon. */
const ENOUGH = 90;
/** So much, and what this side sends is not why an answer comes late. */
const PLENTY = 150;
/** An answer takes so much longer than on the quiet moments of this line, in ms. */
const LATE_MS = 700;
const LOST = 0.15;
const LASTS_MS = 2_000;
/** What was held back shows after a while: the line has to send first what waits in it. */
const SHOWS_AFTER_MS = 6_000;
/** So long the browser needs to find out how much room there is for a picture that just began. */
const SETTLES_MS = 8_000;
/** Held back again so soon: the line did not carry it. */
const HOLDS_AFTER_MS = 30_000;
const SOON_MS = 10_000;
/** Whoever says nothing for so long has no words that a picture could hold up. */
const SILENT_MS = 60_000;
const FIRST_TRY_MS = 30_000;
const LONGEST_MS = 300_000;
/** The quiet time of a line is forgotten after one to two of these. */
const QUIET_FOR_MS = 60_000;
/** But a line that is so much slower than it ever was is full, and not further away. */
const SLOWER_AT_MOST_MS = 1_000;

export class DirectLine {
	/** What is held back now. The last one comes back first, so the voice is whole before a picture is tried. */
	readonly held: GivesWay[] = [];
	private pair = '';
	private quietNow = Infinity;
	private quietBefore = Infinity;
	private quietSince = -Infinity;
	private quietest = Infinity;
	private going: GivesWay[] = [];
	private strainedSince = Infinity;
	private calmSince = Infinity;
	/** The voice has had all it wants since then. */
	private wholeSince = Infinity;
	private silentSince = Infinity;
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

		const broken = way.tooMuch || inPieces(way), strained = this.isStrained(way, going) || broken, pictures = going.filter(isPicture);
		this.strainedSince = strained ? Math.min(this.strainedSince, way.at) : Infinity;
		this.calmSince = strained ? Infinity : Math.min(this.calmSince, way.at);
		this.wholeSince = way.voiceSmall ? Infinity : Math.min(this.wholeSince, way.at);
		this.silentSince = way.silent ? Math.min(this.silentSince, way.at) : Infinity;
		if (broken && pictures.length) this.holdBack(way, pictures);
		else if ((way.tooMuch || way.at - this.strainedSince >= LASTS_MS) && going.length && way.at - this.heldAt >= SHOWS_AFTER_MS) {
			// The voice gets small at once and comes back in two steps.
			this.holdBack(way, pictures.length ? pictures.slice(0, 1) : going);
		} else if (way.at - this.calmSince >= LASTS_MS && this.held.length && this.mayTry(way)) this.letGo(way);
		this.going = GIVES_WAY.filter((one) => sends.includes(one) && !this.held.includes(one));
		return this.held.join() !== before;
	}

	private isStrained(way: Way, going: GivesWay[]): boolean {
		const late = way.trip !== null && way.trip - this.quiet(way) > LATE_MS;
		const lossy = way.lost !== null && way.lost > LOST;
		const room = way.room ?? 0;
		// Without a picture the browser does not find out how much would fit through, and a shared screen has a connection of its own.
		const short = way.room !== null && room < TOO_LITTLE && going.includes('camera') && way.at - this.begunAt >= SETTLES_MS;
		return short || ((late || lossy) && room < PLENTY);
	}

	private holdBack(way: Way, what: GivesWay[]): void {
		this.held.push(...what);
		this.held.sort((one, other) => GIVES_WAY.indexOf(one) - GIVES_WAY.indexOf(other));
		if (this.begunAt > this.heldAt) { // else it is the next step of the same trouble, and no other try that failed
			this.failed = way.at - this.begunAt < HOLDS_AFTER_MS;
			this.wait = this.failed ? Math.min(LONGEST_MS, this.wait * 2) : FIRST_TRY_MS;
		}
		this.heldAt = way.at;
		this.strainedSince = Infinity;
	}

	private mayTry(way: Way): boolean {
		const next = this.held[this.held.length - 1], since = way.at - Math.max(this.heldAt, this.begunAt);
		if (isPicture(next) && way.at - this.wholeSince < SOON_MS && way.at - this.silentSince < SILENT_MS) return false;
		// The line carries what went last, so the next one may follow. When it does not, that one shows within these seconds.
		const holds = this.begunAt > this.heldAt;
		if (holds || (isPicture(next) && way.room !== null && way.room >= ENOUGH && !this.failed)) return since >= SOON_MS;
		return since >= this.wait;
	}

	private letGo(way: Way): void {
		this.held.pop();
		this.begunAt = way.at;
		this.calmSince = Infinity;
	}

	/** How long an answer takes when nothing waits in the line. */
	private quiet(way: Way): number {
		if (way.pair !== this.pair) Object.assign(this, { pair: way.pair, quietNow: Infinity, quietBefore: Infinity, quietSince: way.at, quietest: Infinity });
		if (way.at - this.quietSince > QUIET_FOR_MS) Object.assign(this, { quietBefore: this.quietNow, quietNow: Infinity, quietSince: way.at });
		this.quietNow = Math.min(this.quietNow, way.trip ?? Infinity);
		this.quietest = Math.min(this.quietest, this.quietNow);
		return Math.min(this.quietNow, this.quietBefore, this.quietest + SLOWER_AT_MOST_MS);
	}
}
