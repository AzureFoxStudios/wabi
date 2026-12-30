/**
 * pictureViewer.ts: notices when the pictures of the others are more than this person's own line can take.
 * Then the voices come late too, because the server sends everything over one connection. Every piece says
 * when it was sent, so one that takes longer than the quickest did shows how much is waiting in between.
 *
 * The pictures then stop until that has come through. How fast it did says what this line carries, and so
 * what is left for pictures beside the voices. When not even the smallest has room, they stay away for a while.
 */
import { Allowance, roomNeeded, STEPS } from './pictureBrake';

/** Nobody's pictures take more than this: there is no limit. */
export const PLENTY = 260_000;
/** The smallest picture there is needs this much. */
const LEAST = roomNeeded(STEPS.camera[STEPS.camera.length - 1]);
const LATE_MS = 150;
const VERY_LATE_MS = 400;
/** The server answers this much later than on a quiet moment: it is this line, and not that of whoever sends. */
const OWN_LINE_MS = 100;
/** Below this the line is free again. The own picture, on its way up, may keep an answer waiting nearly as long. */
const FREE_MS = 200;
const FREE_FOR_MS = 1_000;
const HOLD_AT_MOST_MS = 8_000;
const HOLD_LONGEST_MS = 60_000;
/** How long there is none when the smallest was too much. Each time it still is, twice as long. */
const AWAY_MS = 30_000;
const AWAY_LONGEST_MS = 120_000;
/** Pictures that went on for this long did have room. */
const HELD_UP_MS = 20_000;
const MEASURE_MS = 2_000;
/** What waited came through so fast that it says little about the line. */
const TOO_SHORT_MS = 300;
const DEAD_AFTER_MS = 300;
/** What was asked for shows this much later, after it went there and the next picture came back. */
const TAKES_EFFECT_MS = 500;
/** The two clocks do not run at the same speed, and the way may get longer: the quickest slowly loses its value. */
const DRIFT = 0.005;

/** How long the pieces of one picture or one voice take, beyond the quickest. */
export class Delay {
	/** When the last one came. */
	cameAt = 0;
	private quickest = Infinity;
	private least = Infinity;
	private notBefore = -Infinity;

	came(at: number, now: number): void {
		const took = now - at;
		this.quickest = Math.min(took, this.quickest + (now - this.cameAt) * DRIFT);
		this.cameAt = now;
		if (at >= this.notBefore) this.least = Math.min(this.least, took);
	}

	/** The shortest delay since the last look: a burst after a short gap is no line that is full. 0 when nothing came that says anything. */
	look(): number {
		const late = this.least - this.quickest;
		this.least = Infinity;
		return Number.isFinite(late) ? late : 0;
	}

	/** Pieces that are on their way already say nothing about what is asked for now. */
	forget(now: number): void {
		this.least = Infinity;
		this.notBefore = now - this.quickest + TAKES_EFFECT_MS;
	}
}

export class PictureViewer {
	private readonly delays = new Map<string, Delay>();
	/** What came in: over the last two seconds, or since the pictures were stopped. */
	private came: { at: number; bytes: number; voice: boolean }[] = [];
	/** Bytes a second of all voices and all pictures, as they come while nothing holds them up. */
	private voices = 0;
	private pictures = 0;
	private cameAt = -Infinity;
	private lookedAt = -Infinity;
	/** It grows slowly: that it is too much shows only after a while, and by then more is on its way. */
	private readonly room = new Allowance(PLENTY, LEAST, PLENTY, 1.15);
	private heldAt = -Infinity;
	private wentOnAt = -Infinity;
	private holdFor = HOLD_AT_MOST_MS;
	private freeSince: number | null = null;
	private awayUntil = -Infinity;
	private awayFor = AWAY_MS;
	/** No pictures for the moment, until what is under way has come through, or for longer. */
	holding = false;

	/** `stops`: whether the pictures really stop when this says so. */
	constructor(private readonly stops = true) {}

	/** A piece of a picture. `key`: which one; `at`: its sender's clock, which older apps do not say. */
	piece(key: string, at: number | undefined, bytes: number, now: number): void {
		this.came.push({ at: now, bytes, voice: false });
		this.cameAt = now;
		if (at === undefined) return;
		let delay = this.delays.get(key);
		if (!delay) this.delays.set(key, delay = new Delay());
		delay.came(at, now);
	}

	/** A piece of a voice came over the same line. */
	voice(bytes: number, now: number): void { this.came.push({ at: now, bytes, voice: true }); }

	/** Five times a second: the bytes a second that the pictures of all others together may take. Null: as many as they like,
	 *  0: none for now. `lineLate`: how much later than usual the server answers, null when it does not. */
	look(now: number, lineLate: number | null): number | null {
		const since = this.holding && now >= this.awayUntil ? this.heldAt : now - MEASURE_MS, before = this.lookedAt;
		this.came = this.came.filter(({ at }) => at > since);
		this.lookedAt = now;
		if (this.holding) return this.wait(now, lineLate);
		// On a dead line, or between two pictures. Without pictures for longer there is nothing that could be too much.
		if ((this.came.at(-1)?.at ?? 0) <= before || (this.cameAt <= before && now - this.cameAt < MEASURE_MS)) return this.said;

		if (now - this.wentOnAt > MEASURE_MS) {
			this.voices = Math.max(this.voices * 0.97, this.perSecond(true));
			this.pictures = Math.max(this.pictures * 0.9, this.perSecond(false));
		}
		if (now - this.wentOnAt > HELD_UP_MS) this.awayFor = AWAY_MS;
		const late = Math.max(0, ...[...this.delays.values()].map((delay) => delay.look()));
		const strain = late < LATE_MS || (lineLate !== null && lineLate < OWN_LINE_MS) ? 0 : late < VERY_LATE_MS ? 1 : 2;
		const least = this.room.value <= LEAST;
		if (!this.room.look(now, strain, this.pictures)) return this.said;
		this.holdFor = now - this.wentOnAt < 10_000 ? Math.min(HOLD_LONGEST_MS, this.holdFor * 2) : HOLD_AT_MOST_MS;
		this.holding = true;
		this.heldAt = now;
		this.freeSince = null;
		if (least && this.stops) this.stayAway(now);
		return 0;
	}

	/** Nothing comes that could be measured: the answers of the server say when the line is free. They are also late when
	 *  the way up is full, which no picture of the others can help: so it does not wait for that forever. */
	private wait(now: number, lineLate: number | null): number {
		const free = (lineLate ?? 0) < FREE_MS;
		if (this.awayUntil > this.heldAt) {
			if (now < this.awayUntil || (!free && now < this.awayUntil + AWAY_MS)) return 0;
		} else {
			this.freeSince = free ? this.freeSince ?? now : null;
			if ((this.freeSince === null || now - this.freeSince < FREE_FOR_MS) && now - this.heldAt < this.holdFor) return 0;
			const left = this.carried() - this.voices;
			this.room.atMost(left);
			if (left < LEAST && this.stops) {
				this.stayAway(now);
				return 0;
			}
		}
		this.holding = false;
		this.wentOnAt = now;
		this.room.goesOn(now);
		for (const delay of this.delays.values()) delay.forget(now);
		return this.said;
	}

	private get said(): number | null { return this.room.value < PLENTY ? this.room.value : null; }

	private stayAway(now: number): void {
		this.awayUntil = now + this.awayFor;
		this.awayFor = Math.min(AWAY_LONGEST_MS, this.awayFor * 2);
	}

	/** Bytes a second this line carried while all that had been waiting came through, with a little to spare.
	 *  When nothing at all came for a moment it was dead, which says nothing about how much it carries. */
	private carried(): number {
		const last = this.came.findLastIndex(({ voice }) => !voice);
		let bytes = 0, took = 0, before = this.heldAt;
		for (const one of this.came.slice(0, last + 1)) {
			bytes += one.bytes;
			took += Math.min(one.at - before, DEAD_AFTER_MS);
			before = one.at;
		}
		return took < TOO_SHORT_MS ? Infinity : bytes * 1000 / took * 0.9;
	}

	private perSecond(voices: boolean): number {
		return this.came.reduce((sum, { bytes, voice }) => sum + (voice === voices ? bytes : 0), 0) * 1000 / MEASURE_MS;
	}

	/** This picture has ended: its owner's clock is not needed any more. */
	forget(key: string): void { this.delays.delete(key); }
}
