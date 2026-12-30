/**
 * pieceDelay.ts: every piece of a voice or a picture says when it was sent, by its sender's own clock. Nobody knows how far
 * that clock is from this one. But a piece that takes longer than the quickest did had to wait somewhere, and it shows how long.
 */

/** The two clocks do not run at quite the same speed: the quickest slowly loses its value. */
const DRIFT = 0.0003;

/** How long the pieces of one voice or picture take, beyond the quickest. */
export class PieceDelay {
	private quickest = Infinity;
	private noted = 0;
	private least = Infinity;
	private notBefore = -Infinity;
	/** The next piece says anew how long the way is, up to this. */
	private anew: number | null = null;

	/** Says how much longer than the quickest this one took. */
	came(at: number, now: number): number {
		const took = now - at;
		if (at >= this.notBefore) {
			if (this.anew !== null) this.quickest = Math.min(took, this.anew);
			this.anew = null;
			this.least = Math.min(this.least, took);
		}
		this.quickest = Math.min(took, this.quickest + (now - this.noted) * DRIFT);
		this.noted = now;
		return took - this.quickest;
	}

	/** The shortest delay since the last look: a burst after a short gap is no line that is full. Null when nothing came that says anything. */
	look(): number | null {
		const late = this.least - this.quickest;
		this.least = Infinity;
		return Number.isFinite(late) ? late : null;
	}

	/** What was sent up to `ms` from now says nothing any more. The way may be `slower` than before by so much, when that is given. */
	forget(now: number, ms: number, slower?: number): void {
		this.least = Infinity;
		this.notBefore = now - this.quickest + ms;
		if (slower !== undefined) this.anew = this.quickest + slower;
	}
}

/** What somebody's last words said holds for so long: a thin voice in which nobody speaks sends one piece a second. */
const HOLDS_MS = 1_200;

/** How late the words of the others come. */
export class VoicesOnTheirWay {
	/** `sure`: there was a moment when nothing waited in front of them, so how late they are can be told. */
	private readonly people = new Map<string, { delay: PieceDelay; sure: boolean; late: number; at: number }>();

	came(who: string, at: number, now: number): void {
		let one = this.people.get(who);
		if (!one) this.people.set(who, one = { delay: new PieceDelay(), sure: false, late: 0, at: -Infinity });
		one.delay.came(at, now);
	}

	/** Five times a second. `free`: nothing waits on this person's own line. */
	look(now: number, free: boolean): void {
		for (const one of this.people.values()) {
			const late = one.delay.look();
			if (late === null) continue;
			one.sure ||= free;
			one.late = late;
			one.at = now;
		}
	}

	/** Ms later than usual, of whoever comes latest. Null when nobody says anything, or nobody knows what is usual. */
	late(now: number): number | null {
		const said = [...this.people.values()].filter(({ sure, at }) => sure && now - at < HOLDS_MS).map(({ late }) => late);
		return said.length ? Math.max(...said) : null;
	}
}
