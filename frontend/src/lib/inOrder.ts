/**
 * inOrder.ts: pieces of a voice that reach the server in one go, as they do after every lost packet, may leave it the wrong way
 * round. Played as they come they would cut words into pieces. So one that is ahead waits a moment for those before it.
 */

/** They come right behind each other. What is not here after this long is lost, or was never sent. */
const WAITS_MS = 100;
/** Further ahead, or further behind, nothing was overtaken: some were not sent, or the numbers begin anew. */
const NEAR = 50;

type Later = (run: () => void, ms: number) => () => void;
const later: Later = (run, ms) => { const timer = setTimeout(run, ms); return () => clearTimeout(timer); };

export class InOrder<Piece extends { at?: number }> {
	private next = 0;
	/** When the last one that was played had been sent, by their clock. */
	private sentAt = 0;
	private readonly early = new Map<number, Piece>();
	private wait: (() => void) | null = null;

	constructor(private readonly play: (piece: Piece) => void, private readonly after: Later = later) {}

	/** Number 0 begins a new row. An old app gives that number to every piece. */
	came(number: number, piece: Piece): void {
		const ahead = number - this.next;
		// Those behind it were heard already. But not when it was sent later than they were: the last piece of the row before may
		// come behind the beginning of this one, and then the count goes on from there.
		if (number && ahead < 0 && ahead >= -NEAR && (piece.at ?? 0) <= this.sentAt) return;
		if (number && ahead > 0 && ahead <= NEAR) {
			this.early.set(number, piece);
			this.wait ??= this.after(() => this.playEarly(), WAITS_MS);
			return;
		}
		if (ahead) this.playEarly();
		this.hear(number, piece);
		for (let one = this.early.get(this.next); one !== undefined; one = this.early.get(this.next)) {
			this.early.delete(this.next);
			this.hear(this.next, one);
		}
		if (!this.early.size) this.stop();
	}

	private hear(number: number, piece: Piece): void {
		this.next = number + 1;
		this.sentAt = Math.max(this.sentAt, piece.at ?? 0);
		this.play(piece);
	}

	private playEarly(): void {
		const all = [...this.early].sort(([a], [b]) => a - b);
		this.stop();
		for (const [number, piece] of all) this.hear(number, piece);
	}

	/** What waits is not played any more. */
	stop(): void {
		this.wait?.();
		this.wait = null;
		this.early.clear();
	}
}
