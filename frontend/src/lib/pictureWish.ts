/**
 * pictureWish.ts: asks the server to leave something out for this connection in one call, as long as its line has no room
 * for it (`wabidb-pictures`). Everybody else goes on getting it.
 *
 * An older server never answers. But no answer is not a no: on a line that is full it waits behind the pictures for many
 * seconds, or gets lost, and what was asked for holds all the same. So one is missing only when the server has answered
 * something else that went out later. It asks for as long as the call goes on, one question at a time.
 */

export type LeftOut = 'camera' | 'screen' | 'screen-sound';
export const EVERYTHING: readonly LeftOut[] = ['camera', 'screen', 'screen-sound'];

const ANSWER_MS = 3_000;
/** So many missing answers, and none before: this server does not seem to know the question. */
const NEVER_ANSWERS = 3;
/** Then it hears only now and then what is wanted, and at once when that changes. */
const ALL_THE_SAME_MS = 60_000;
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

	/** `less`: the server lets something through again that it left out. `hasRead`: it has answered something that went out
	 *  after this moment. */
	constructor(private readonly socket: any, private readonly sessionId: string, private readonly less: () => void = () => {},
		private readonly hasRead: (at: number) => boolean = () => true) {}

	/** This is to be left out from now on, and nothing else. */
	want(leaveOut: readonly LeftOut[]): void {
		const wanted = [...new Set(leaveOut)].sort();
		if (this.can === false && wanted.join() !== this.wanted.join()) this.wait(null);
		this.wanted = wanted;
		this.ask();
	}

	close(): void {
		this.closed = true;
		this.wait(null);
	}

	/** Asks again so much later. */
	private wait(ms: number | null): void {
		if (this.waits !== null) clearTimeout(this.waits);
		this.waits = ms === null ? null : setTimeout(() => { this.waits = null; this.ask(); }, ms);
	}

	private ask(): void {
		if (this.closed || this.asking || this.waits !== null || typeof this.socket.timeout !== 'function') return;
		const { wanted } = this, at = performance.now();
		if (this.sure && this.held.join() === wanted.join()) return;
		this.asking = true;
		this.sure = false;
		this.socket.timeout(ANSWER_MS).emit('wabidb-pictures', { sessionId: this.sessionId, leaveOut: wanted }, (error: unknown, answer?: { ok?: boolean; leaveOut?: string[] }) => {
			this.asking = false;
			if (this.closed) return;
			if (error || !answer) {
				if (this.can === null && this.hasRead(at) && ++this.silent >= NEVER_ANSWERS) this.can = false;
				if (this.can === false && wanted.join() === this.wanted.join()) this.wait(ALL_THE_SAME_MS); else this.ask();
				return;
			}
			this.can ||= answer.ok === true || null;
			const held = answer.ok ? [...(answer.leaveOut ?? [])].sort() : this.held, before = this.held;
			this.held = held;
			this.sure = answer.ok === true && held.join() === wanted.join();
			if (!this.sure) this.wait(AGAIN_MS);
			if (before.some((one) => !held.includes(one))) this.less();
			this.ask();
		});
	}
}
