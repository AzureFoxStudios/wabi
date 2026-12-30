/**
 * pictureViewer.ts: notices when the pictures of the others are more than this person's own line can take.
 * Then the voices come late too, because the server sends everything over one connection. Every piece says
 * when it was sent, so one that takes longer than the quickest did shows how much is waiting in between.
 *
 * The pictures then stop until that has come through. How fast it did says what this line carries, and so
 * what is left for pictures beside the voices. When not even the smallest has room, they stay away for a while.
 *
 * In a call of two the other one sends less, down to the smallest. With more people everybody gets the same pictures:
 * there the server leaves some out for this person alone, the cameras first, then the screens. The sound of a shared
 * screen counts as a part of its picture.
 */
import { Allowance, roomNeeded, STEPS } from './pictureBrake';
import type { LeftOut } from './pictureWish';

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
/** With more people a try means more pictures, and so more waiting for the voices. There the person can say when. */
const AWAY_LONGEST_WITH_OFFERS_MS = 480_000;
/** Pictures that went on for this long did have room. */
const HELD_UP_MS = 20_000;
const MEASURE_MS = 2_000;
/** What waited came through so fast that it says little about the line. */
const TOO_SHORT_MS = 300;
const DEAD_AFTER_MS = 300;
/** What was asked for shows this much later, after it went there and the next picture came back. */
const TAKES_EFFECT_MS = 500;
/** The two clocks do not run at quite the same speed: the quickest slowly loses its value. */
const DRIFT = 0.0003;
/** The way may have become longer, but by no more than this: more is a line that is full. */
const SLOWER_AT_MOST_MS = 1_000;
/** Not every piece says when it was sent. Then the line itself has to be late for so long. */
const LINE_LATE_FOR_MS = 1_000;
/** Without a picture for so long nobody knows any more what the line has room for. */
const FORGET_AFTER_MS = 300_000;

/** Pictures that may come: they need so many bytes a second at least, and `without` is what the server leaves out. */
export interface PictureOffer { need: number; without: readonly LeftOut[] }
const JUST_SMALL: readonly PictureOffer[] = [{ need: LEAST, without: [] }];
const NO_PICTURES: readonly LeftOut[] = ['camera', 'screen', 'screen-sound'];
/** Not even the last offer has room. */
const NONE = Infinity;

/** How long the pieces of one picture take, beyond the quickest. */
class Delay {
	private quickest = Infinity;
	private noted = 0;
	private least = Infinity;
	private notBefore = -Infinity;
	/** The next piece says anew how long the way is, up to this. */
	private anew: number | null = null;

	came(at: number, now: number): void {
		const took = now - at;
		if (at >= this.notBefore) {
			if (this.anew !== null) this.quickest = Math.min(took, this.anew);
			this.anew = null;
			this.least = Math.min(this.least, took);
		}
		this.quickest = Math.min(took, this.quickest + (now - this.noted) * DRIFT);
		this.noted = now;
	}

	/** The shortest delay since the last look: a burst after a short gap is no line that is full. Null when nothing came that says anything. */
	look(): number | null {
		const late = this.least - this.quickest;
		this.least = Infinity;
		return Number.isFinite(late) ? late : null;
	}

	/** Pieces that are on their way already say nothing about what is asked for now. `free`: nothing waits on the line. */
	forget(now: number, free: boolean): void {
		this.least = Infinity;
		this.notBefore = now - this.quickest + TAKES_EFFECT_MS;
		if (free) this.anew = this.quickest + SLOWER_AT_MOST_MS;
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
	private lineLateSince: number | null = null;
	/** Nothing has said yet whether the pictures that go on have room. */
	private begins = false;
	/** It grows slowly: that it is too much shows only after a while, and by then more is on its way. */
	private readonly room = new Allowance(PLENTY, LEAST, PLENTY, 1.15);
	private heldAt = -Infinity;
	private wentOnAt = -Infinity;
	private holdFor = HOLD_AT_MOST_MS;
	private freeSince: number | null = null;
	/** Which of the offers it is now, and when to try the better one. */
	private at = 0;
	private tryAt = Infinity;
	private awayFor = AWAY_MS;
	private failedAt = -Infinity;
	/** The person wants to see them, whatever the voices say. */
	private wished = false;
	/** No pictures for the moment, until what is under way has come through, or for longer. */
	holding = false;
	/** While the server leaves pictures out for this person alone: what there is to choose from, the best first. */
	offers: readonly PictureOffer[] | null = null;
	/** With offers: not even the voices have room as they are, so there is no picture. */
	noRoom = false;

	/** Whether the pictures stop when this says so, without the help of the server. */
	stops = true;

	/** There are none, and not only for the moment. */
	get away(): boolean { return this.holding && this.at === NONE; }

	/** What this person does without now. */
	get without(): readonly LeftOut[] { return this.holding ? NO_PICTURES : this.leftOut; }
	/** The same, but for the moment in which nothing comes until the line is free. */
	get leftOut(): readonly LeftOut[] { return this.offer.without; }

	private get choice(): readonly PictureOffer[] { return this.offers ?? JUST_SMALL; }
	private get offer(): PictureOffer { return this.choice[Math.min(this.at, this.choice.length - 1)]; }

	/** A piece of a picture. `key`: which one; `at`: its sender's clock, which older apps do not say. */
	piece(key: string, at: number | undefined, bytes: number, now: number): void {
		this.came.push({ at: now, bytes, voice: false });
		this.cameAt = now;
		if (at === undefined) return;
		let delay = this.delays.get(key);
		if (!delay) this.delays.set(key, delay = new Delay());
		delay.came(at, now);
	}

	/** A piece of the sound of a shared screen. */
	sound(bytes: number, now: number): void {
		this.came.push({ at: now, bytes, voice: false });
		this.cameAt = now;
	}

	/** A piece of a voice came over the same line. */
	voice(bytes: number, now: number): void { this.came.push({ at: now, bytes, voice: true }); }

	/** Five times a second: the bytes a second that the pictures of all others together may take. Null: as many as they like,
	 *  0: none for now. `lineLate`: how much later than usual the server answers, null when it does not. */
	look(now: number, lineLate: number | null): number | null {
		this.room.least = this.offer.need;
		this.room.most = Math.max(PLENTY, 4 * this.offer.need);
		if (!this.noRoom) this.wished = false;
		this.weigh(now, lineLate);
		// Nobody has to stop for one person when the server leaves the pictures out.
		if (this.holding && (this.away || !this.offers)) return this.offers ? null : 0;
		return this.room.value < this.room.most ? this.room.value : null;
	}

	/** The person wants to see them, now and all. */
	comeBack(now: number): void {
		this.awayFor = AWAY_MS;
		this.goOn(now, 0);
		this.wished = true;
	}

	private weigh(now: number, lineLate: number | null): void {
		const since = this.holding && !this.away ? this.heldAt : now - MEASURE_MS, before = this.lookedAt;
		this.came = this.came.filter(({ at }) => at > since);
		this.lookedAt = now;
		if (this.noRoom) {
			if (!this.wished && !this.away) {
				this.hold(now);
				this.at = NONE;
			}
			this.tryAt = now; // when the voices have room again, there may be some for a picture at once
			this.awayFor = AWAY_MS;
		}
		this.lineLateSince = (lineLate ?? 0) < LATE_MS ? null : this.lineLateSince ?? now;
		if (this.holding) return this.wait(now, lineLate);
		if (now - this.cameAt > FORGET_AFTER_MS) this.room.value = this.room.most;
		// A dead line, or nothing of a picture: that says nothing about whether it is too much.
		if (this.cameAt <= before) return;

		if (now - this.wentOnAt > MEASURE_MS) {
			this.voices = Math.max(this.voices * 0.97, this.perSecond(true));
			this.pictures = Math.max(this.pictures * 0.9, this.perSecond(false));
		}
		if (!this.at && now - this.wentOnAt > HELD_UP_MS) this.awayFor = AWAY_MS;
		const late = this.late(now, lineLate);
		if (late === null) return;
		if (this.begins) this.room.goesOn(now);
		this.begins = false;
		const strain = late < LATE_MS || (lineLate !== null && lineLate < OWN_LINE_MS) ? 0 : late < VERY_LATE_MS ? 1 : 2;
		const least = this.room.value <= this.offer.need;
		if (this.room.look(now, strain, this.pictures)) {
			this.holdFor = now - this.wentOnAt < 10_000 ? Math.min(HOLD_LONGEST_MS, this.holdFor * 2) : HOLD_AT_MOST_MS;
			this.hold(now);
			if (least) this.settleFor(now, this.at + 1);
		} else if (this.at && !strain && now >= this.tryAt) this.goOn(now, Math.min(this.at, this.choice.length) - 1);
	}

	/** How late the pictures come. When none of them says so, the line does. Null when nobody can tell yet. */
	private late(now: number, lineLate: number | null): number | null {
		const said = [...this.delays.values()].map((delay) => delay.look()).filter((late) => late !== null);
		if (said.length) return Math.max(...said);
		if (this.lineLateSince === null) return 0;
		return now - this.lineLateSince >= LINE_LATE_FOR_MS ? lineLate : null;
	}

	private hold(now: number): void {
		this.holding = true;
		this.wished = false;
		this.heldAt = now;
		this.freeSince = null;
	}

	/** Nothing comes that could be measured: the answers of the server say when the line is free. They are also late when
	 *  the way up is full, which no picture of the others can help: so it does not wait for that forever. */
	private wait(now: number, lineLate: number | null): void {
		const free = (lineLate ?? 0) < FREE_MS;
		if (this.away) {
			if (!this.noRoom && now >= this.tryAt && (free || now >= this.tryAt + AWAY_MS)) this.goOn(now, this.choice.length - 1);
			return;
		}
		this.freeSince = free ? this.freeSince ?? now : null;
		if ((this.freeSince === null || now - this.freeSince < FREE_FOR_MS) && now - this.heldAt < this.holdFor) return;
		const left = this.carried() - this.voices;
		if (this.stops || this.offers) while (!this.away && left < this.offer.need) this.settleFor(now, this.at + 1);
		if (!this.away) this.goOn(now, this.at, left, free);
	}

	/** `left`: the bytes a second that there are for pictures, as far as anybody knows. They begin with what they need at least.
	 *  `free`: nothing waits on the line any more. */
	private goOn(now: number, at: number, left = 0, free = false): void {
		this.holding = false;
		this.at = at;
		this.wentOnAt = now;
		this.tryAt = Math.max(this.tryAt, now + HELD_UP_MS); // the better one comes when this one had room for a while
		this.room.least = this.offer.need;
		this.room.atMost(left);
		this.begins = true;
		for (const delay of this.delays.values()) delay.forget(now, free);
	}

	/** So much was too much, and the better one is tried again after a while, each time later. */
	private settleFor(now: number, at: number): void {
		if (!this.stops && !this.offers) return;
		this.at = at < this.choice.length ? at : NONE;
		if (this.failedAt === this.heldAt) return;
		this.failedAt = this.heldAt;
		this.tryAt = now + this.awayFor;
		this.awayFor = Math.min(this.offers ? AWAY_LONGEST_WITH_OFFERS_MS : AWAY_LONGEST_MS, this.awayFor * 2);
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
