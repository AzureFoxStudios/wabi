/**
 * callLock.ts: one private call of two, locked from device to device. It lives as long as the call, whatever way that goes: when a
 * line drops, or a direct connection gives way to the one through the server, the keys stay.
 *
 *  - Through the server every piece is locked here and opened there (callPieces.ts, sframe.ts). Each side has a key of its own for
 *    what it sends, made for this call, and hands it over under the keys of the chats (callKeys.ts, hpke.ts).
 *  - From device to device the connection locks by itself. Here it is tied to the two people: each signs for its own end.
 *
 * It is locked, or it is not, and it always says which. What this device sends is locked from the first moment, also while nobody
 * knows yet whether the other app can open it: an older one plays and shows nothing of it (callPieces.ts). Only when it is clear
 * that the other app or device has no lock does the call open, and the sign changes before the first open piece goes out. Once the
 * other side has shown that it can lock, this call never opens any more; an open one may still be locked. Where calls with this
 * person were locked before, only that they are here goes out in the open until the person has said so.
 *
 * What it cannot do is in docs/ENCRYPTION_STATUS.md.
 */

import { toBase64, type Bytes } from './bytes';
import { descriptionText, deviceOf, handOver, helloFits, makeHello, readWords, takeOver, type CallIdentity, type End, type Hello, type Keys, type KeyWords } from './callKeys';
import { Arriving, isBeginning, ReceivingKey, sealPiece, type Piece, type SendingKey } from './callPieces';
import { newKeyPair, publicBytes } from './hpke';
import { frameKey } from './sframe';
import { stableUserPrefix } from '../pictureStreams';

/**
 * asking      nobody knows yet whether the other app can lock. What goes out is locked
 * waiting     it can, and its key is not here yet
 * missing     and it is not coming
 * new-device  this person wants to be asked before a device counts that was never seen before
 * locked
 * open        it is not locked, and `why` says why
 * ask         it would be open, and calls with this person were locked before: until somebody says so, only that they are here goes out
 * wrong       it is not who it says it is. The call has to end
 */
export type LockState = 'asking' | 'waiting' | 'missing' | 'new-device' | 'locked' | 'open' | 'ask' | 'wrong';
export type WhyOpen = 'older-app' | 'no-key-there' | 'no-key-here';
export type WhyWrong = 'signature' | 'changed-keys';
export interface LockView { readonly state: LockState; readonly why?: WhyOpen | WhyWrong }

/** The way through the server. There is none while the call goes from device to device. */
export interface LockWire {
	/** These words go out in the open. */
	say(words: KeyWords): void;
	/** This goes out like everything else of the call: under lock. */
	send(piece: Piece): void;
	/** This may be heard and seen. */
	pass(piece: Piece): void;
	/** What goes out is locked with another key from now on, or in the open: every sound and picture has to begin anew. */
	beginAnew(): void;
}

export interface LockHost {
	/** null, or a refusal: this device can keep no key. */
	readonly identity: Promise<CallIdentity | null>;
	/** Calls with this person were locked on this device before. */
	readonly lockedBefore: boolean;
	/** Done when it can be seen. */
	show(view: LockView): unknown;
	/** They record the call, or have stopped. It came through the lock, so nobody on the way has made it up or left it out. */
	recording?(on: boolean): void;
	now?(): number;
}

/** A device says at most so often what it has said already, and asks again after so long, or so long once it has stopped hoping. */
const REPEAT_MS = 1_000;
const AGAIN_MS = 2_000;
const LATER_MS = 5_000;
/** The other one is here, and its key is not: after so long it is not coming any more. */
const PATIENCE_MS = 15_000;
/** An older server does not say whether the other app can lock. Then silence has to be the answer. Whoever was called is in the
 *  call before the other one. */
const SILENT_MS = { caller: 5_000, called: 15_000 };
/** Somebody else's app says these things, and each costs some work. */
const MOST_WORDS = 16;
const MOST_KEYS = 4;
/** The number of a key leaves room for the steps that one key can take in a bigger call (RFC 9605, 5.1). */
const STEPS = 16;

interface Mine { identity: CallIdentity; pair: CryptoKeyPair; end: End }
interface Theirs { end: End; accepted: boolean; signed: boolean; kept: boolean; keys: Map<number, ReceivingKey> }
type OwnKey = SendingKey & { secret: Bytes };

async function ownKey(number: number): Promise<OwnKey> {
	const secret = crypto.getRandomValues(new Uint8Array(32));
	return { secret, key: await frameKey(secret, number * STEPS, 'encrypt'), next: 0 };
}

export class CallLock {
	private records = false;
	private theyRecord = false;
	/** This server passes on what each says with the ring, so the answer told them which pair is this one's. */
	private cards = false;
	private readonly start: Promise<Mine | null>;
	private sending: Promise<OwnKey | null>;
	private made = 0;
	/** The device on the other end. One at a time: the first that has shown that it is theirs stays. */
	private theirs: Theirs | null = null;
	private handed: { to: Theirs; keys: Keys } | null = null;
	private why: WhyOpen | null = null;
	/** The sign says that it is open, so it may be. */
	private openly = false;
	private wrong: WhyWrong | null = null;
	private mayOpen: boolean;
	/** A connection stands that nobody has signed for. No key changes that, so this call stays open until its end. */
	private loose = false;
	private over = false;

	private wire: LockWire | null = null;
	private readyAt: number | null = null;
	/** Since when the other one is there without its key. */
	private since: number | null = null;
	private toldAt = -Infinity;
	private askedAt = -Infinity;
	private owes = false;
	private work: Promise<unknown> = Promise.resolve();
	private working = 0;
	private shown = '';
	/** Who waits for a person to say something. */
	private readonly held: ((may: boolean) => void)[] = [];
	/** How sounds in the open began, as long as nobody knows whether they may be heard. */
	private readonly early = new Map<string, Piece>();
	private readonly arriving: Arriving;

	/** `me` and `other` the way the server writes them for everybody: user-7. */
	constructor(readonly session: string, readonly me: string, readonly other: string, private readonly part: 'caller' | 'called', private readonly host: LockHost) {
		this.mayOpen = !host.lockedBefore;
		this.start = this.begin().catch(() => null);
		this.sending = this.start.then((mine) => mine && ownKey(this.made));
		this.arriving = new Arriving(() => this.sender(this.theirs!.end), (kid) => this.theirs?.keys.get(kid), (piece) => this.wire?.pass(piece),
			(on) => this.theySay(on), () => this.now());
		void this.start.then((mine) => { if (!mine) void this.opens('no-key-here'); });
	}

	private now(): number { return this.host.now?.() ?? performance.now(); }
	private sender({ user, hello }: End) { return { session: this.session, user, device: hello.device }; }
	private theySay(records: boolean): void {
		if (records === this.theyRecord || this.over) return;
		this.theyRecord = records;
		this.host.recording?.(records);
	}

	private async begin(): Promise<Mine | null> {
		const identity = await this.host.identity;
		if (!identity) return null;
		const pair = await newKeyPair();
		return { identity, pair, end: { user: this.me, hello: await makeHello(this.session, this.me, identity, toBase64(await publicBytes(pair.publicKey))) } };
	}

	/** Whether what comes from the other side can be read: with its key through the server, with its signature from device to device. */
	private get fits(): boolean { return !!this.theirs && (this.theirs.keys.size > 0 || (this.theirs.signed && !this.wire)); }

	get view(): LockView {
		if (this.wrong) return { state: 'wrong', why: this.wrong };
		if (this.why) return { state: this.mayOpen ? 'open' : 'ask', why: this.why };
		if (this.theirs && !this.theirs.accepted) return { state: 'new-device' };
		if (this.fits) return { state: 'locked' };
		if (this.since !== null && this.now() - this.since >= PATIENCE_MS) return { state: 'missing' };
		return { state: this.theirs || this.since !== null ? 'waiting' : 'asking' };
	}

	private async changed(): Promise<void> {
		const view = this.view, text = JSON.stringify(view);
		if (this.over || text === this.shown) return;
		this.shown = text;
		await this.host.show(view);
	}

	// ---------------------------------------------------------------------------
	// What the person can do about it
	// ---------------------------------------------------------------------------

	talkAnyway(): void {
		this.mayOpen = true;
		void this.changed().then(() => this.goOpen());
	}

	tryAgain(): void {
		if (this.since !== null) this.since = this.now();
		void this.tell();
		void this.changed();
	}

	/** This device records the call, or has stopped. It stands in everything that goes out from now on, and is said at once. */
	recordsNow(on: boolean): void {
		if (on === this.records) return;
		this.records = on;
		this.wire?.send({ sessionId: this.session, kind: 'video', seq: 0, payload: '', ended: true, here: 'yes' });
	}

	/** Their new device counts from now on. */
	accept(): void {
		if (!this.theirs || this.theirs.accepted) return;
		this.theirs.accepted = true;
		void this.tell();
		void this.changed();
		this.settle();
	}

	end(): void {
		this.theySay(false); // where a page breaks off, nobody says that it has stopped
		this.over = true;
		this.wire = null;
		this.settle();
	}

	// ---------------------------------------------------------------------------
	// The ring and the answer
	// ---------------------------------------------------------------------------

	/** What this device says about itself when it rings, or when it answers. */
	async card(): Promise<string> {
		const mine = await this.start;
		await this.work;
		return JSON.stringify(mine ? { hello: mine.end.hello, ...await this.handing(mine) } : { none: 1 });
	}

	/** What the other one said. null: the server asked for it, and that app knows nothing of it. undefined: the server is older, so
	 *  nobody knows. Done when it has been looked at. */
	async met(card: string | null | undefined): Promise<void> {
		if (card === undefined) return;
		this.cards = true;
		if (card === null) return this.opens('older-app');
		let words: unknown;
		try { words = JSON.parse(card); } catch { return; }
		await this.heed(readWords(words));
	}

	// ---------------------------------------------------------------------------
	// Through the server
	// ---------------------------------------------------------------------------

	attach(wire: LockWire): void {
		if (this.over) return;
		this.wire = wire;
		this.readyAt = this.since = null;
		this.arriving.again();
		void this.changed();
	}

	detach(wire: LockWire): void { if (this.wire === wire) this.wire = null; }

	/** This device is in the call over there now, for the first time or again. */
	ready(): void {
		this.readyAt = this.now();
		void this.tell();
	}

	/** What may go out of this: the piece under lock, as it is, or nothing. That this side hangs up goes out as it is: the server
	 *  hears that anyway, and locking would take until after the call. While the person is asked, the other app hears that they are
	 *  here and nothing else, or it would think that they are gone. */
	outgoing(piece: Piece): Piece | Promise<Piece | null> | null {
		if (this.openly || piece.here === 'gone') return piece;
		if (!this.wrong && !this.why) return this.sealed(piece);
		return this.wrong || !piece.here ? null : { sessionId: this.session, kind: 'video', seq: 0, payload: '', ended: true, here: piece.here };
	}

	private async sealed(piece: Piece): Promise<Piece | null> {
		try {
			const sending = await this.sending, mine = await this.start;
			return sending && mine && await sealPiece(piece, this.sender(mine.end), sending, this.records);
		} catch { return null; }
	}

	/** Everything that comes in for this call. The server writes on it who sent it. */
	came(piece: Piece): void {
		if (this.over || this.wrong || stableUserPrefix(String(piece.userId)) !== this.other) return;
		if (piece.lock && typeof piece.lock === 'object') {
			void this.heed(readWords(piece.lock), true);
			this.theyAreHere(piece, 'yes');
			return;
		}
		// The server keeps how a sound began for whoever comes later: this may be from a call before, and nobody is here yet.
		const beginning = isBeginning(piece);
		if (piece.lock) {
			if (!beginning) this.since ??= this.now();
			this.arriving.came(piece);
			return;
		}
		if (this.openly || piece.here === 'gone') { this.wire?.pass(piece); return; }
		// It can lock: then this does not come from there.
		if (this.theirs || this.since !== null) return;
		if (beginning) { this.early.set(`${piece.source === 'screen'} ${piece.seq ?? 0}`, piece); return; }
		this.theyAreHere(piece, piece.here);
		void this.opens('older-app');
	}

	/** Nothing of this can be read, or may be. But they are in the call, so it goes on; or they say that they hang up. */
	private theyAreHere({ sessionId, userId, senderSocket }: Piece, here: unknown): void {
		this.wire?.pass({ sessionId, userId, senderSocket, kind: 'video', seq: 0, payload: '', ended: true, here });
	}

	/** Every half a second. */
	tick(): void {
		if (this.over || this.wrong) return;
		const now = this.now();
		this.arriving.look();
		if (this.wire && this.readyAt !== null && this.why !== 'no-key-here') {
			const keys = this.theirs?.keys.size, lost = this.arriving.waitsSince;
			if (this.owes && now - this.toldAt >= REPEAT_MS) void this.tell();
			else if (!this.why && !this.theirs && this.since === null && now - this.readyAt >= SILENT_MS[this.part]) void this.opens('older-app');
			else if (!this.why && !keys && now - this.toldAt >= (this.view.state === 'missing' ? LATER_MS : AGAIN_MS)) void this.tell();
			else if (keys && lost !== null && now - lost >= REPEAT_MS && now - this.askedAt >= AGAIN_MS) {
				this.askedAt = now;
				this.wire.say({ ask: 1 });
			}
		}
		void this.changed();
	}

	/** One after the other: each may change what the next one meets. `here`: it came through the call, so they are in it. */
	private heed(words: KeyWords, here = false): Promise<unknown> {
		if (this.working >= MOST_WORDS) return this.work;
		this.working++;
		return this.work = this.work.then(async () => {
			if (this.over || this.wrong) return;
			if (words.hello) await this.takeHello(words.hello);
			else if (words.none) await this.opens('no-key-there');
			if (words.keys) await this.takeKeys(words.keys);
			if (here && !this.why && !this.theirs?.keys.size) this.since ??= this.now();
			if (words.hello || words.ask) this.answer();
			await this.changed();
		}).catch(() => undefined).finally(() => { this.working--; });
	}

	private async takeHello(hello: Hello): Promise<void> {
		const mine = await this.start, before = this.theirs;
		if (!mine || (before && before.end.hello.device === hello.device && before.end.hello.call === hello.call)) return;
		const fits = await helloFits(this.session, this.other, hello, mine.identity);
		// Looked at only now, because it may just have changed. They are here already, with another device.
		if (this.loose || (before && (before.signed || before.keys.size))) return;
		if (!fits) { this.breaks('signature'); return; }
		const known = mine.identity.knows(this.other, deviceOf(hello));
		if (known === 'changed') { this.breaks('changed-keys'); return; }
		this.theirs = { end: { user: this.other, hello }, accepted: known === 'yes' || mine.identity.takesNew(), signed: false, kept: known === 'yes', keys: new Map() };
		const wasOpen = this.why !== null;
		this.why = null;
		this.openly = false;
		if (this.handed) { // what the other device was given is not for this one
			this.handed = null;
			this.sending = ownKey(++this.made);
		} else if (!wasOpen) { this.settle(); return; }
		this.wire?.beginAnew();
		this.settle();
	}

	private async takeKeys(keys: Keys): Promise<void> {
		const mine = await this.start, { theirs } = this;
		if (!mine || !theirs?.accepted || theirs.keys.has(keys.kid) || keys.kid < Math.max(0, ...theirs.keys.keys())) return;
		const secret = await takeOver(this.session, theirs.end, mine.end, mine.pair, keys, mine.identity);
		if (!secret) return;
		theirs.keys.set(keys.kid, new ReceivingKey(await frameKey(secret, keys.kid, 'decrypt')));
		if (theirs.keys.size > MOST_KEYS) theirs.keys.delete([...theirs.keys.keys()][0]);
		this.since = null;
		await this.keep(mine, theirs);
		this.arriving.look();
	}

	/** It has shown that it is theirs, in this call: so it is known from now on. */
	private async keep({ identity }: Mine, theirs: Theirs): Promise<void> {
		if (theirs.kept) return;
		theirs.kept = true;
		await identity.keep(theirs.end.user, deviceOf(theirs.end.hello)).catch(() => undefined);
	}

	/** At once when they have nothing of it yet, otherwise now and then. */
	private answer(): void {
		if (this.handed?.to === this.theirs && this.now() - this.toldAt < REPEAT_MS) this.owes = true;
		else void this.tell();
	}

	private async tell(): Promise<void> {
		this.owes = false;
		this.toldAt = this.now();
		const { wire } = this, mine = await this.start;
		if (!wire || this.readyAt === null) return;
		// With the hello each time: they can have met another one since, and then this key would not fit to that.
		const words: KeyWords = mine ? { hello: mine.end.hello, ...await this.handing(mine) } : { none: 1 };
		if (this.wire === wire) wire.say(words);
	}

	/** The key for what this device sends, for theirs. */
	private async handing(mine: Mine): Promise<KeyWords> {
		const { theirs } = this, sending = await this.sending;
		if (!theirs?.accepted || !sending) return {};
		if (this.handed?.to === theirs && this.handed.keys.kid === sending.key.kid) return { keys: this.handed.keys };
		const keys = await handOver(this.session, mine.end, [theirs.end], sending.key.kid, sending.secret, mine.identity);
		// Another device has taken its place meanwhile: then this key is for that one, and nobody else gets it.
		if (this.theirs !== theirs) return {};
		this.handed = { to: theirs, keys };
		return { keys };
	}

	// ---------------------------------------------------------------------------
	// From device to device
	// ---------------------------------------------------------------------------

	/** A description of this end of the connection, signed. An older app passes over the signature. `what`: the message it goes in. */
	async signed<Description extends object>(what: string, description: Description): Promise<Description> {
		const mine = await this.start, { records } = this, plain: Description = JSON.parse(JSON.stringify(description)); // as the other end gets it
		await this.work; // what they have said until now says for whom this is
		if (!mine) return { ...plain, lock: { none: 1 } };
		const sig = await mine.identity.sign(descriptionText(this.session, mine.end, this.theirs?.end.hello.call, what, plain, records));
		return { ...plain, lock: { hello: mine.end.hello, ...(records && { records: 1 }), sig } };
	}

	/** Whether this description of the other end may be used: it is theirs, or the call is open and may be. Waits while the person is asked. */
	async takes(what: string, description: object): Promise<boolean> {
		const { lock, ...plain } = description as { lock?: unknown }, words = readWords(lock);
		const { sig, records } = (lock ?? {}) as { sig?: unknown; records?: unknown };
		const mine = await this.start;
		if (mine && words.hello) await this.heed({ hello: words.hello });
		else await this.work;
		const { theirs } = this;
		if (!theirs) {
			if (!this.wrong) await this.opens(words.none ? 'no-key-there' : 'older-app');
			// Meanwhile the other app may have shown that it can lock after all. Then what nobody has signed is not from there.
			if (!await this.mayTalk() || !this.openly) return false;
			return this.loose = true;
		}
		// Another device of theirs, or somebody who puts himself in between.
		if (words.hello && words.hello.call !== theirs.end.hello.call) return false;
		const names = async (pair?: string) => typeof sig === 'string' &&
			await mine!.identity.verify(theirs.end.hello.sign, descriptionText(this.session, theirs.end, pair, what, plain, Boolean(records)), sig);
		// Only the first offer over a server that leaves the cards out comes from somebody who has heard nothing of this device yet.
		if (!mine || !(await names(mine.end.hello.call) || (this.part === 'called' && !this.cards && await names()))) {
			this.breaks('signature');
			return false;
		}
		if (!await this.mayTalk() || this.theirs !== theirs) return false; // it may be another device that was let in
		theirs.signed = true;
		this.theySay(Boolean(records));
		await this.keep(mine, theirs);
		await this.changed();
		return true;
	}

	/** false: the call is over, or must not go on. */
	private mayTalk(): Promise<boolean> {
		if (this.over || this.wrong) return Promise.resolve(false);
		if (this.openly || this.theirs?.accepted) return Promise.resolve(true);
		return new Promise((may) => this.held.push(may));
	}

	private settle(): void {
		const may = !this.over && !this.wrong;
		if (may && !this.openly && !this.theirs?.accepted) return;
		for (const one of this.held.splice(0)) one(may);
	}

	// ---------------------------------------------------------------------------

	/** The other app or device has no lock, or this one has none. Never after the other one has shown that it can. */
	private async opens(why: WhyOpen): Promise<void> {
		if (this.theirs || this.wrong || this.over) return;
		// That an app is older is a guess where it says nothing. When it speaks up after all, its own reason counts.
		if (this.why && !(this.why === 'older-app' && why === 'no-key-there')) return;
		this.why = why;
		await this.changed();
		this.goOpen();
	}

	private goOpen(): void {
		if (!this.why || !this.mayOpen || this.openly || this.over) return;
		this.openly = true;
		for (const piece of this.early.values()) this.wire?.pass(piece);
		this.early.clear();
		this.wire?.beginAnew();
		this.settle();
	}

	private breaks(why: WhyWrong): void {
		if (this.over || this.wrong) return;
		this.wrong = why;
		void this.changed();
		this.settle();
	}
}
