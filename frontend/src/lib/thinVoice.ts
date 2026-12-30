/**
 * thinVoice.ts: what a weak line means for the voices of a call that goes through the server. Pictures give way first
 * (pictureBrake.ts, pictureViewer.ts). When words are still late, every voice on this line is packed thin: the own one, and
 * those of the others because this end asks for it. One decision for all of them, because they wait in the same row.
 *
 * A word that cannot get out at all is not kept: whoever comes back from a dead line says what they say now, and not what
 * they said a quarter of a minute ago. No clocks and no browser in here.
 */

/** Words may come this much later than on a quiet moment. A lost packet on a long way holds them up for half a second. */
const LATE_MS = 250;
/** They were late for too long, in ms times seconds: a second late for 0.6 s is as bad as a third of one for 2 s. */
const TOO_MUCH = 600;
/** As long as there are pictures on the line, something else can give way. */
const TOO_MUCH_WITH_PICTURES = 1_500;
const PICTURES_FOR_MS = 2_000;
/** After so long the line is tried: whether it takes more again. Each time that it does not, the next try waits twice as long. */
const TRY_AFTER_MS = 60_000;
const TRY_LATEST_MS = 480_000;
/** Not while words are late now and then. */
const CALM_MS = 20_000;
/** What a try sends there and back for each voice, and how much longer than a small mark it may take. */
const TRIAL_BYTES = 3_000;
const TRIAL_MOST = 12_000;
const TRIAL_LATE_MS = 150;
/** The own words wait this long to get out: from here on they are dropped, and below the second they go out again. */
const STUCK_MS = 1_500;
const OUT_AGAIN_MS = 600;
const THEIRS_FOR_MS = 3_000;

export class VoiceRoom {
	/** The voices on this line are packed thin. */
	thin = false;
	/** The own words do not get out. */
	stuck = false;
	private strain = 0;
	private lookedAt = -Infinity;
	private lateAt = -Infinity;
	private picturesAt = -Infinity;
	private triedAt = -Infinity;
	private fullAt = -Infinity;
	private tryAfter = TRY_AFTER_MS;
	private theirs = { late: 0, at: -Infinity };

	/** A few times a second. `late`: how much later than on a quiet moment the line answers. `theirs`: how much later than
	 *  the quickest the pieces of the others came just now, 0 when none did. `pictures`: some went over the line. */
	look(now: number, late: number, theirs: number, pictures: boolean): void {
		const since = Math.min(1_000, now - this.lookedAt);
		this.lookedAt = now;
		if (pictures) this.picturesAt = now;
		if (late > LATE_MS) this.lateAt = now;
		this.strain = late > LATE_MS ? this.strain + late * since / 1_000 : 0;
		if (!this.thin && this.strain > (now - this.picturesAt < PICTURES_FOR_MS ? TOO_MUCH_WITH_PICTURES : TOO_MUCH)) {
			this.thin = true;
			if (now - this.fullAt < TRY_AFTER_MS) this.waitLonger(); else this.tryAfter = TRY_AFTER_MS;
			this.triedAt = now;
		}
		// An answer is late when either way is full. What the others send comes the same way as the answer: whatever is
		// not late there waits at this end.
		if (theirs >= this.theirs.late || now - this.theirs.at > THEIRS_FOR_MS) this.theirs = { late: theirs, at: now };
		this.stuck = late - this.theirs.late > (this.stuck ? OUT_AGAIN_MS : STUCK_MS);
	}

	/** The bytes to send there and back now, to see whether the line takes full voices again; 0: not now. `voices`: how many come. */
	trial(now: number, voices: number): number {
		if (!this.thin || now - this.triedAt < this.tryAfter || now - this.lateAt < CALM_MS) return 0;
		this.triedAt = now;
		return Math.min(TRIAL_MOST, TRIAL_BYTES * Math.max(1, voices));
	}

	/** They took so much longer than a small mark. */
	tried(now: number, longer: number): void {
		if (longer > TRIAL_LATE_MS) { this.waitLonger(); return; }
		this.thin = false;
		this.fullAt = now;
	}

	private waitLonger(): void { this.tryAfter = Math.min(TRY_LATEST_MS, this.tryAfter * 2); }
}

/** This device has one line to the server, whatever call it is in, and it stays as weak as it is when a connection is replaced. */
export const voiceRoom = new VoiceRoom();
