/**
 * pictureWish.ts: asks the server to leave something out for this connection in one call, as long as its line has no room
 * for it (`wabidb-pictures`). Everybody else goes on getting it.
 *
 * An older server never answers. But no answer is not a no: on a line that is full the answer gets lost as well, and what
 * was asked for holds all the same. So it asks until it hears something, one question at a time.
 */

export type LeftOut = 'camera' | 'screen' | 'screen-sound';

const ANSWER_MS = 3_000;
/** So many questions in a row without an answer, and none before: this server does not know them. */
const NEVER_ANSWERS = 3;
/** It said no, because this connection is not in the call yet or not any more. Or it could not do all of it. */
const AGAIN_MS = 3_000;

export class PictureWish {
	/** Whether this server does it; null while nobody knows. */
	can: boolean | null = null;
	private wanted: string[] = [];
	/** What the server left out when it last said so; a call begins with everything. `sure`: nothing was asked since. */
	private held: string[] = [];
	private sure = false;
	private silent = 0;
	private asking = false;
	private closed = false;
	private waits: ReturnType<typeof setTimeout> | null = null;

	/** `less`: the server lets something through again that it left out. */
	constructor(private readonly socket: any, private readonly sessionId: string, private readonly less: () => void = () => {}) {}

	/** This is to be left out from now on, and nothing else. */
	want(leaveOut: readonly LeftOut[]): void {
		this.wanted = [...new Set(leaveOut)].sort();
		this.ask();
	}

	close(): void {
		this.closed = true;
		if (this.waits !== null) clearTimeout(this.waits);
	}

	private ask(): void {
		if (this.closed || this.asking || this.waits !== null || this.can === false || typeof this.socket.timeout !== 'function') return;
		const { wanted } = this;
		if (this.sure && this.held.join() === wanted.join()) return;
		this.asking = true;
		this.sure = false;
		this.socket.timeout(ANSWER_MS).emit('wabidb-pictures', { sessionId: this.sessionId, leaveOut: wanted }, (error: unknown, answer?: { ok?: boolean; leaveOut?: string[] }) => {
			this.asking = false;
			if (this.closed) return;
			if (error || !answer) {
				if (this.can === null && ++this.silent >= NEVER_ANSWERS) this.can = false;
				this.ask();
				return;
			}
			this.can ||= answer.ok === true || null;
			const held = answer.ok ? [...(answer.leaveOut ?? [])].sort() : this.held, before = this.held;
			this.held = held;
			this.sure = answer.ok === true && held.join() === wanted.join();
			if (!this.sure) this.waits = setTimeout(() => { this.waits = null; this.ask(); }, AGAIN_MS);
			if (before.some((one) => !held.includes(one))) this.less();
			this.ask();
		});
	}
}
