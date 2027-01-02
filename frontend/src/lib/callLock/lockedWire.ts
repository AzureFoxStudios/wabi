/**
 * lockedWire.ts: stands between a call and the connection to the server. The relay and the lane of pictures take it for the
 * connection: what they send is locked on its way out, and what comes in is opened before they hear of it (PieceLock). Everything
 * that is no piece of the call goes through as it is.
 */

import type { LockWire } from './callLock';
import type { KeyWords } from './callKeys';
import type { Piece } from './callPieces';

const MEDIA = 'wabidb-media';
type Listener = (piece: Piece) => void;

/** What a connection needs of the lock of a call, of two (callLock.ts) or of a group (groupLock.ts). */
export interface PieceLock {
	readonly session: string;
	outgoing(piece: Piece): Piece | Promise<Piece | null> | null;
	came(piece: Piece): void;
	attach(wire: LockWire): void;
	detach(wire: LockWire): void;
	/** This device is in the room over there now, for the first time or again. */
	ready?(): void;
}

export class LockedWire implements LockWire {
	private readonly listeners = new Set<Listener>();
	private tail: Promise<unknown> = Promise.resolve();
	private queued = 0;

	/** `under`: the connection itself. `anew`: whatever sends over this begins again, with a full picture and how the sound is to be read. */
	constructor(readonly under: any, private readonly lock: PieceLock, private readonly anew: () => void = () => {}) {}

	get id(): string | undefined { return this.under.id; }
	get connected(): boolean { return this.under.connected; }
	get io(): unknown { return this.under.io; }
	get timeout(): any { return this.under.timeout?.bind(this.under); }

	on(event: string, listener: any): void {
		if (event !== MEDIA) { this.under.on(event, listener); return; }
		this.listeners.add(listener);
		if (this.listeners.size > 1) return;
		this.under.on(MEDIA, this.came);
		this.lock.attach(this);
	}

	off(event: string, listener: any): void {
		if (event !== MEDIA) { this.under.off(event, listener); return; }
		if (!this.listeners.delete(listener) || this.listeners.size) return;
		this.under.off(MEDIA, this.came);
		this.lock.detach(this);
	}

	emit(event: string, ...words: any[]): void {
		if (event === MEDIA) this.send(words[0]); else this.under.emit(event, ...words);
	}

	/** Done when everything that was handed over until now has gone out, or never will. Locking takes a moment. */
	get gone(): Promise<unknown> | undefined { return this.queued ? this.tail : undefined; }

	private readonly came = (piece: Piece): void => {
		if (piece?.sessionId === this.lock.session && piece.senderSocket !== this.id) this.lock.came(piece);
	};

	/** One after the other, in the order in which they were handed over, and only over the connection that they were meant for. */
	send(piece: Piece): void {
		const locked = this.lock.outgoing(piece);
		if (!locked) return;
		if (!(locked instanceof Promise) && (!this.queued || piece.here === 'gone')) { this.under.emit(MEDIA, locked); return; }
		const { id } = this.under;
		this.queued++;
		this.tail = this.tail.then(() => locked).then((ready) => {
			if (ready && this.under.id === id && this.under.connected !== false) this.under.emit(MEDIA, ready);
		}).catch(() => undefined).finally(() => { this.queued--; });
	}

	// --- what the lock asks of it ---

	say(words: KeyWords): void {
		if (this.under.connected !== false) this.under.emit(MEDIA, { sessionId: this.lock.session, kind: 'video', seq: 0, payload: '', ended: true, lock: words });
	}
	pass(piece: Piece): void { for (const listener of [...this.listeners]) listener(piece); }
	beginAnew(): void { this.anew(); }
}
