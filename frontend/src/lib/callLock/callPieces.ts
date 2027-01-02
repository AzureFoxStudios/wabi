/**
 * callPieces.ts: what one piece of a call looks like under lock, on its way through the server, and how it is taken in.
 *
 * In the open stays what the server needs to pass it on: which call, voice or picture, camera or screen, its number. Who sent it
 * the server writes on it, and how much it is it can see. Everything else is inside (sframe.ts): the sound or the picture, its words,
 * and when it was sent. What is in the open cannot be changed either, because the lock covers it.
 *
 *   a piece     { sessionId, kind, source, seq, payload: <the locked piece>, lock: 1 }
 *   only words  { sessionId, kind: 'video', seq: 0, payload: '', ended: true, lock: '<the locked words>' }
 *
 * An app from before the lock finds no sound in the first, and takes it for the change of a picture that it never got. It passes
 * over the second. So it plays and shows nothing of them, and whoever sends to such an app has to send in the open, and say so
 * (callLock.ts).
 *
 * Inside: one byte that says what follows and whether this device records the call, when it was sent (4 bytes), the words (2 bytes
 * for their length, then JSON), the rest. That they record stands in every piece, so nobody on the way can keep it from the others.
 */

import { bigEndian, fromBase64, joined, toBase64, utf8, type Bytes } from './bytes';
import { openFrame, readHeader, sealFrame, type FrameHeader, type FrameKey } from './sframe';

/** A message of `wabidb-media`, as the relay and the lane write and read it (pictureWire.ts). */
export interface Piece {
	sessionId: string;
	userId?: string;
	senderSocket?: string;
	kind?: string;
	source?: string;
	seq?: number;
	payload?: string;
	at?: number;
	lock?: unknown;
	[word: string]: unknown;
}

/** Whose piece it is, and in which call. */
export interface Sender { readonly session: string; readonly user: string; readonly device: string }
/** A key for sending, with the next number under it. No number may ever come twice. */
export interface SendingKey { readonly key: FrameKey; next: number }

const WITH_TIME = 1, WITH_WORDS = 2, RECORDS = 4;
const NOTHING = new Uint8Array(0);
const reader = new TextDecoder('utf-8', { fatal: true });

function packed(words: object, at: number | undefined, records: boolean, media: Bytes): Bytes {
	const text = Object.keys(words).length ? utf8(JSON.stringify(words)) : NOTHING;
	return joined(Uint8Array.of((at === undefined ? 0 : WITH_TIME) | (text.length ? WITH_WORDS : 0) | (records ? RECORDS : 0)),
		at === undefined ? NOTHING : bigEndian(at, 4), text.length ? bigEndian(text.length, 2) : NOTHING, text, media);
}

/** null: a newer app has put something in that this one does not know. */
function unpacked(inside: Bytes): { at?: number; words: Record<string, unknown>; records: boolean; media: Bytes } | null {
	if (!inside.length || inside[0] > (WITH_TIME | WITH_WORDS | RECORDS)) return null;
	const view = new DataView(inside.buffer, inside.byteOffset, inside.byteLength);
	let from = 1, at: number | undefined, words: Record<string, unknown> = {};
	try {
		if (inside[0] & WITH_TIME) { at = view.getUint32(from); from += 4; }
		if (inside[0] & WITH_WORDS) {
			const end = from + 2 + view.getUint16(from);
			if (end > inside.length) return null;
			words = JSON.parse(reader.decode(inside.subarray(from + 2, end)));
			from = end;
		}
	} catch { return null; }
	return words && typeof words === 'object' ? { at, words, records: (inside[0] & RECORDS) > 0, media: inside.slice(from) } : null;
}

const inTheOpen = ({ session, user, device }: Sender, kind: string, source: string | undefined, seq: number): Bytes =>
	utf8(JSON.stringify(['wabi-call-piece-v1', session, user, device, kind, source ?? '', seq]));

/** The same piece under lock. It takes its number at once, before it waits for anything. */
export async function sealPiece(piece: Piece, sender: Sender, sending: SendingKey, records = false): Promise<Piece> {
	const number = sending.next++;
	const { sessionId, userId: _user, kind = 'audio', source, seq = 0, payload, at, ended, ...words } = piece;
	// The clock of the page fits in there for 49 days.
	const time = at !== undefined && Number.isInteger(at) && at >= 0 && at < 2 ** 32 ? at : undefined;
	if (at !== undefined && time === undefined) Object.assign(words, { at });
	if (payload) {
		const media = fromBase64(payload);
		if (!media) throw new Error('This piece of a call is no base64');
		const frame = await sealFrame(sending.key, number, inTheOpen(sender, kind, source, seq), packed(words, time, records, media));
		return { sessionId, kind, ...(source && { source }), seq, payload: toBase64(frame), lock: 1 };
	}
	const frame = await sealFrame(sending.key, number, inTheOpen(sender, 'words', '', 0), packed({ ...words, ...(source && { source }) }, time, records, NOTHING));
	return { sessionId, kind: 'video', seq: 0, payload: '', ended: true, lock: toBase64(frame) };
}

/** So many numbers back it is still known whether one has come. That is some seconds of voice and pictures. */
const REMEMBERS = 1024;

/** A key of somebody else, and which numbers have come under it. */
export class ReceivingKey {
	private highest = -1;
	private readonly came = new Float64Array(REMEMBERS).fill(-1);

	constructor(readonly key: FrameKey) {}

	/** Whether this number counts: each one does once. Only what fits is asked about, so a made-up piece takes no number away from a
	 *  real one, and neither does one of an earlier call, also when both are here at the same time. */
	takes(counter: number): boolean {
		// It was here before, or it is too old to know.
		if (counter <= this.highest - REMEMBERS || this.came[counter % REMEMBERS] === counter) return false;
		this.came[counter % REMEMBERS] = counter;
		this.highest = Math.max(this.highest, counter);
		return true;
	}
}

/** The key for a piece that came before it is on its way too. Later the sound of it would be old. */
const WAITS_MS = 2_000;
const MOST_WAIT = 400;

interface Opened { piece: Piece; records: boolean; key: ReceivingKey }
interface Waiting { piece: Piece; header: FrameHeader; frame: Bytes; until: number; begun?: true; done?: true; clear?: Opened }

/** The first two pieces of a sound say how it is to be read. Without them nothing of it can be heard. */
export const isBeginning = ({ kind, seq, payload }: Piece): boolean => kind !== 'video' && (seq ?? 0) <= 1 && !!payload;
const soundOf = ({ source, senderSocket }: Piece): string => JSON.stringify([source === 'screen', senderSocket ?? '']);

/** So many sounds of somebody are remembered: voice and screen, over the last few connections. */
const MOST_SOUNDS = 8;
function remember<One>(sounds: Map<string, One>, sound: string, one: One): void {
	sounds.delete(sound);
	sounds.set(sound, one);
	if (sounds.size > MOST_SOUNDS) sounds.delete([...sounds.keys()][0]);
}

/** The pieces of one sender: opened as they come, and passed on in the same order. */
export class Arriving {
	private line: Waiting[] = [];
	/** How each sound began: for a key that comes later, and for a relay that takes the place of this one. */
	private readonly unread = new Map<string, Waiting[]>();
	private readonly begun = new Map<string, Piece[]>();
	/** How their voice and the sound of their screen began last. */
	private readonly latest = new Map<string | undefined, FrameHeader>();

	/** `sender` is asked only once there is a key: until then nobody may know which device it is. `recording`: what each piece says
	 *  about that. */
	constructor(private readonly sender: () => Sender, private readonly keyOf: (kid: number) => ReceivingKey | undefined,
		private readonly pass: (piece: Piece) => void, private readonly recording: (on: boolean) => void = () => {},
		private readonly now: () => number = () => performance.now()) {}

	/** Since when something waits for a key that is not here, or null. */
	get waitsSince(): number | null {
		const first = this.line.find(({ begun }) => !begun);
		return first ? first.until - WAITS_MS : null;
	}

	came(piece: Piece): void {
		const frame = fromBase64(typeof piece.lock === 'string' ? piece.lock : piece.payload ?? '');
		const header = frame && readHeader(frame);
		if (!header) return;
		this.line.push({ piece, header, frame, until: this.now() + WAITS_MS });
		this.look();
		if (this.line.length <= MOST_WAIT) return;
		const waiting = this.line.filter(({ begun }) => !begun);
		if (waiting.length <= MOST_WAIT) return;
		this.line.splice(this.line.indexOf(waiting[0]), 1);
		this.giveUp(waiting[0]);
	}

	/** A key has come, or time has passed. */
	look(): void {
		for (const [sound, pieces] of this.unread) {
			if (!this.keyOf(pieces[0].header.kid)) continue;
			this.unread.delete(sound);
			this.line.unshift(...pieces);
		}
		for (const one of this.line) {
			const key = one.begun ? undefined : this.keyOf(one.header.kid);
			if (!key) continue;
			one.begun = true;
			void this.opened(one, key).catch(() => undefined).then((clear) => {
				one.clear = clear;
				one.done = true;
				this.passOn();
			});
		}
		this.passOn();
	}

	/** How the sounds began that are heard now, once more. */
	again(): void { for (const pieces of this.begun.values()) for (const piece of pieces) this.pass(piece); }

	private passOn(): void {
		while (this.line.length) {
			const first = this.line[0], { clear, header } = first;
			if (!first.done && (first.begun || this.now() < first.until)) return;
			this.line.shift();
			if (!first.done) this.giveUp(first);
			if (!clear) continue;
			const { piece, records } = clear, begins = isBeginning(piece), last = this.latest.get(piece.source);
			// Of two that are the same the one that came first is heard, whichever was opened sooner.
			const counts = clear.key.takes(header.counter);
			// Long after all the others can come how a sound began: the server says that once more to whoever had left the sound out.
			const late = begins && (!last || header.kid > last.kid || (header.kid === last.kid && header.counter > last.counter));
			if (!counts && !late) continue;
			if (begins) {
				if (late) this.latest.set(piece.source, header);
				const sound = soundOf(piece), before = piece.seq ? this.begun.get(sound) ?? [] : [];
				remember(this.begun, sound, [...before.slice(0, 1), piece]);
			}
			if (counts) this.recording(records); // what stood in the late one is not how it is now
			this.pass(piece);
		}
	}

	private giveUp(one: Waiting): void {
		if (one.begun || !isBeginning(one.piece)) return;
		const sound = soundOf(one.piece);
		remember(this.unread, sound, [...(one.piece.seq ? (this.unread.get(sound) ?? []).slice(0, 1) : []), one]);
	}

	private async opened({ piece, header, frame }: Waiting, key: ReceivingKey): Promise<Opened | undefined> {
		const { sessionId, userId, senderSocket, source, seq = 0 } = piece, kind = piece.kind === 'video' ? 'video' : 'audio', words = typeof piece.lock === 'string';
		const sender = this.sender();
		const inside = await openFrame(key.key, header, words ? inTheOpen(sender, 'words', '', 0) : inTheOpen(sender, kind, source, seq), frame);
		const clear = inside && unpacked(inside);
		if (!clear) return undefined;
		const from = { sessionId, userId, senderSocket, ...(clear.at !== undefined && { at: clear.at }) };
		const open: Piece = words
			? { ...clear.words, ...from, kind: 'video', seq: 0, payload: '', ended: true }
			: { ...clear.words, ...from, kind, source, seq, payload: toBase64(clear.media) };
		return { piece: open, records: clear.records, key };
	}
}
