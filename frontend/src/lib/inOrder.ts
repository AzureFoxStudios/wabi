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

export class InOrder<Piece> {
	private next = 0;
	private readonly early = new Map<number, Piece>();
	private wait: (() => void) | null = null;

	constructor(private readonly play: (piece: Piece) => void, private readonly after: Later = later) {}

	/** Number 0 begins a new row. An old app gives that number to every piece. */
	came(number: number, piece: Piece): void {
		const ahead = number - this.next;
		if (number && ahead < 0 && ahead >= -NEAR) return; // those behind it were heard already
		if (number && ahead > 0 && ahead <= NEAR) {
			this.early.set(number, piece);
			this.wait ??= this.after(() => this.playEarly(), WAITS_MS);
			return;
		}
		if (ahead) this.playEarly();
		this.next = number + 1;
		this.play(piece);
		for (let one = this.early.get(this.next); one !== undefined; one = this.early.get(this.next)) {
			this.early.delete(this.next++);
			this.play(one);
		}
		if (!this.early.size) this.stop();
	}

	private playEarly(): void {
		const all = [...this.early].sort(([a], [b]) => a - b);
		this.stop();
		for (const [number, piece] of all) {
			this.next = number + 1;
			this.play(piece);
		}
	}

	/** What waits is not played any more. */
	stop(): void {
		this.wait?.();
		this.wait = null;
		this.early.clear();
	}
}
