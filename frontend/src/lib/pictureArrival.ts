/**
 * pictureArrival.ts: in a call of two the other end says which pieces of a picture have come there. When it stays silent
 * although it should have said so long ago, its line has just got weak. Everything that still went out would stand in line
 * there in front of every word, and the words that tell of it are as late as everything else. So no piece goes out before
 * one has come. A lost packet holds the pieces up for a moment in the same way, and nobody sees that. No clocks in here.
 */

/** Longer than it usually takes: the other end says it about six times a second, and a lost packet on a long way takes its time. */
const OVERDUE_MS = 400;
/** Before the first answer nobody knows how long it takes. */
const FIRST_MS = 1_000;
/** The way there may have become longer: with every answer that much is allowed for. */
const SLOWER_MS = 10;
/** No answer at all: the pieces were lost, or nobody there can say anything. */
const NONE_COMES_MS = 8_000;

export class PictureArrival {
	/** The other end is an app that says what has come. */
	private answers = false;
	/** But nothing was heard of it: its words do not get here, or no picture gets there. */
	private silent = false;
	/** When each piece went out of which nothing was heard yet, the oldest first. */
	private underWay: number[] = [];
	private usual = Infinity;

	/** This app says it, or will. */
	knows(): void { this.answers ||= !this.silent; }

	went(at: number): void { if (this.answers && this.underWay.at(-1) !== at) this.underWay.push(at); }

	/** Everything up to this piece has come. */
	came(at: number, now: number): void {
		this.answers = true;
		this.silent = false;
		this.underWay = this.underWay.filter((one) => one > at);
		this.usual = Math.min(now - at, this.usual + SLOWER_MS);
	}

	/** By how many ms the answer about the oldest piece is late; 0 when there is nothing to wait for. */
	overdue(now: number): number {
		if (!this.underWay.length) return 0;
		const waited = now - this.underWay[0];
		if (waited > NONE_COMES_MS) {
			this.forget();
			this.silent = true;
		}
		return this.answers ? Math.max(0, waited - (this.usual === Infinity ? FIRST_MS : this.usual + OVERDUE_MS)) : 0;
	}

	/** Somebody begins anew at the other end, or more than one watches: what was under way says nothing now. */
	forget(): void { Object.assign(this, { answers: false, silent: false, underWay: [], usual: Infinity }); }
}
