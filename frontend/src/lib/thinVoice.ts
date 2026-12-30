/**
 * thinVoice.ts: what a weak line means for the voices of a call that goes through the server. Pictures give way first
 * (pictureBrake.ts, pictureViewer.ts). When words are still late, every voice on this line is packed thin: the own one, and
 * those of the others because this end asks for it. One decision for all of them, because they wait in the same row.
 *
 * A word that cannot get out, or only seconds later, is not kept: whoever comes back from a dead line says what they say now,
 * and not what they said a quarter of a minute ago. No clocks and no browser in here.
 */

/** Words may come this much later than on a quiet moment. A lost packet on a long way holds them up for half a second. */
const LATE_MS = 250;
/** They were late for too long, in ms times seconds: a second late for 0.6 s is as bad as a third of one for 2 s. */
const TOO_MUCH = 600;
/** As long as there are pictures on the line, something else can give way. */
const TOO_MUCH_WITH_PICTURES = 1_500;
const PICTURES_FOR_MS = 2_000;
/** So late that nothing else can help in time: the line has just got weak. */
const VERY_LATE_MS = 700;
/** Only a weak line, or one half around the world, needs this long until the server has let somebody into the call. */
const SLOW_MS = 500;
/** Whether the line takes more again is tried as soon as words are on time. Each time that it does not, the next try waits
 *  twice as long: a minute, two, four, eight. */
const TRY_AFTER_MS = 60_000;
const TRY_LATEST_MS = 480_000;
/** What a try sends there and back, and how much longer than a small mark it may take. */
const TRIAL_BYTES = 3_000;
const TRIAL_LATE_MS = 150;
/** Nothing at all has come from the server for so long, although an answer is due: then nothing gets out either. */
const STUCK_MS = 1_500;
/** Or it does get out, but waits so long for what is in front of it on the way out; and then no longer. */
const FULL_MS = 1_500;
const FREE_MS = 400;
/** What waited there has come through after this long. When it has not, something big goes out over the same line, such as a file,
 *  and then words that come late are better than none. */
const KEPT_BACK_AT_MOST_MS = 5_000;
const KEPT_BACK_AGAIN_AFTER_MS = 30_000;
/** One look speaks for no longer than this: nobody knows how it was while the page slept, or between two calls. */
const LOOK_FOR_MS = 400;

type Send = (bytes: number, back: (longer: number, now: number) => void) => void;

export class VoiceRoom {
	/** The voices on this line are packed thin. */
	thin = false;
	/** The own words do not get out. `full`: they would, but much too late. */
	stuck = false;
	full = false;
	private keptBackAt = -Infinity;
	private late = false;
	private strain = 0;
	private lookedAt = -Infinity;
	private picturesAt = -Infinity;
	private triedAt = -Infinity;
	private fullAt = -Infinity;
	private tryAfter = TRY_AFTER_MS;

	/** A connection begins, maybe over another line than the last one. The server took so long to let this person in. */
	begin(now: number, took: number): void {
		this.thin = took > SLOW_MS || (this.thin && now - this.lookedAt < TRY_AFTER_MS);
		this.strain = 0;
		this.keptBackAt = -Infinity;
		this.trySoon();
	}

	/** A few times a second. `late`: how much later than on a quiet moment the line answers. `silent`: for how long nothing
	 *  has come at all. `pictures`: some went over the line. `out`: how much of `late` is the way out, as far as that is known. */
	look(now: number, late: number, silent: number, pictures: boolean, out = 0): void {
		const since = Math.min(LOOK_FOR_MS, now - this.lookedAt);
		this.lookedAt = now;
		if (pictures) this.picturesAt = now;
		const full = out > (this.full ? FREE_MS : FULL_MS);
		if (full && !this.full && now - this.keptBackAt >= KEPT_BACK_AGAIN_AFTER_MS) this.keptBackAt = now;
		this.full = full && now - this.keptBackAt < KEPT_BACK_AT_MOST_MS;
		this.stuck = this.full || silent > STUCK_MS;
		this.late = late > LATE_MS;
		this.strain = this.late ? this.strain + late * since / 1_000 : 0;
		if (this.thin || (late <= VERY_LATE_MS && this.strain <= (now - this.picturesAt < PICTURES_FOR_MS ? TOO_MUCH_WITH_PICTURES : TOO_MUCH))) return;
		this.thin = true;
		if (now - this.fullAt < TRY_AFTER_MS) this.waitLonger(now); else this.trySoon();
	}

	/** Whether the line takes full voices again. `send` puts so many bytes on their way there and back, and `back` hears how
	 *  much longer than a small mark they took. */
	tryAgain(now: number, send: Send): void {
		if (!this.thin || this.late || now - this.triedAt < this.tryAfter) return;
		this.triedAt = now;
		send(TRIAL_BYTES, (longer, then) => this.tried(longer, then));
	}

	private tried(longer: number, now: number): void {
		if (longer > TRIAL_LATE_MS) { this.waitLonger(now); return; }
		this.thin = false;
		this.fullAt = now;
	}

	private trySoon(): void {
		this.triedAt = -Infinity;
		this.tryAfter = TRY_AFTER_MS / 2;
	}

	/** It was too much. */
	private waitLonger(now: number): void {
		this.triedAt = now;
		this.tryAfter = Math.min(TRY_LATEST_MS, this.tryAfter * 2);
	}
}

/** This device has one line to the server, whatever call it is in, and it stays as weak as it is when a connection is replaced. */
export const voiceRoom = new VoiceRoom();
