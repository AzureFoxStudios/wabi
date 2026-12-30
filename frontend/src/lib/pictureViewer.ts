/**
 * pictureViewer.ts: notices when the pictures of the others are more than this person's own line can take.
 * Then the voices come late too, because the server sends everything over one connection. Every piece says
 * when it was sent, so one that takes longer than the quickest did shows how much is waiting in between.
 */
import { Allowance } from './pictureBrake';

/** Nobody's pictures take more than this: there is no limit. */
export const PLENTY = 260_000;
const LEAST = 1_500;
const LATE_MS = 250;
const VERY_LATE_MS = 600;
/** The server answers this much later than on a quiet moment: it is this line, and not that of whoever sends. */
const OWN_LINE_MS = 100;
/** Below this the line is free again. The own picture, on its way up, may keep an answer waiting nearly as long. */
const FREE_MS = 200;
const FREE_FOR_MS = 1_000;
const HOLD_AT_MOST_MS = 8_000;
const HOLD_LONGEST_MS = 60_000;
const MEASURE_MS = 2_000;
/** What was asked for shows this much later, after it went there and the next picture came back. */
const TAKES_EFFECT_MS = 500;
/** The two clocks do not run at the same speed, and the way may get longer: the quickest slowly loses its value. */
const DRIFT = 0.005;

/** How long the pieces of one picture take, beyond the quickest. */
class Delay {
	private quickest = Infinity;
	private noted = 0;
	private least = Infinity;
	private notBefore = -Infinity;

	came(at: number, now: number): void {
		const took = now - at;
		this.quickest = Math.min(took, this.quickest + (now - this.noted) * DRIFT);
		this.noted = now;
		if (at >= this.notBefore) this.least = Math.min(this.least, took);
	}

	/** The shortest delay since the last look; 0 when nothing came that says anything. */
	look(): number {
		const late = this.least - this.quickest;
		this.least = Infinity;
		return Number.isFinite(late) ? late : 0;
	}

	/** Pieces that are on their way already say nothing about what is asked for now. */
	forget(now: number): void { this.notBefore = now - this.quickest + TAKES_EFFECT_MS; }
}

export class PictureViewer {
	private readonly delays = new Map<string, Delay>();
	private readonly came: { at: number; bytes: number }[] = [];
	/** It grows slowly: that it is too much shows only after a while, and by then more is on its way. */
	private readonly room = new Allowance(PLENTY, LEAST, PLENTY, 1.1);
	private heldAt = -Infinity;
	private wentOnAt = -Infinity;
	private holdFor = HOLD_AT_MOST_MS;
	private freeSince: number | null = null;
	/** No pictures for the moment, until what is under way has come through. */
	holding = false;

	/** A piece of a picture. `key`: which one; `at`: its sender's clock, which older apps do not say. */
	piece(key: string, at: number | undefined, bytes: number, now: number): void {
		this.came.push({ at: now, bytes });
		if (at === undefined) return;
		let delay = this.delays.get(key);
		if (!delay) this.delays.set(key, delay = new Delay());
		delay.came(at, now);
	}

	/** Twice a second: the bytes a second that the pictures of all others together may take. Null: as many as they like, 0: none for now.
	 *  `lineLate`: how much later than usual the server answers, null when it does not. */
	look(now: number, lineLate: number | null): number | null {
		while (this.came.length && now - this.came[0].at > MEASURE_MS) this.came.shift();
		if (this.holding) {
			// Nothing comes that could be measured: the answers of the server say when the line is free. They are also late when
			// the way up is full, which no picture of the others can help: so it does not wait for that forever.
			this.freeSince = (lineLate ?? 0) < FREE_MS ? this.freeSince ?? now : null;
			if ((this.freeSince === null || now - this.freeSince < FREE_FOR_MS) && now - this.heldAt < this.holdFor) return 0;
			this.holding = false;
			this.wentOnAt = now;
			for (const delay of this.delays.values()) delay.forget(now);
			return this.room.value;
		}
		const late = Math.max(0, ...[...this.delays.values()].map((delay) => delay.look())), before = this.room.value;
		const strain = late < LATE_MS || (lineLate !== null && lineLate < OWN_LINE_MS) ? 0 : late < VERY_LATE_MS ? 1 : 2;
		this.room.look(now, strain, this.came.reduce((sum, { bytes }) => sum + bytes, 0) * 1000 / MEASURE_MS);
		if (this.room.value < before) {
			this.holdFor = now - this.wentOnAt < 10_000 ? Math.min(HOLD_LONGEST_MS, this.holdFor * 2) : HOLD_AT_MOST_MS;
			this.holding = true;
			this.heldAt = now;
			this.freeSince = null;
			return 0;
		}
		return this.room.value < PLENTY ? this.room.value : null;
	}

	/** This picture has ended: its owner's clock is not needed any more. */
	forget(key: string): void { this.delays.delete(key); }
}
