// Two people in a call, and a server between them that does with their messages whatever a test wants. For tests only.
import { toBase64, utf8, type Bytes, fromBase64 } from './bytes';
import type { CallIdentity, Device } from './callKeys';
import { CallLock, type LockView } from './callLock';
import type { Piece } from './callPieces';
import { LockedWire } from './lockedWire';

const SIGNS = { name: 'ECDSA', namedCurve: 'P-256' }, HASH = { name: 'ECDSA', hash: 'SHA-256' };
const publicHalf = async (key: CryptoKey): Promise<string> => toBase64(new Uint8Array(await crypto.subtle.exportKey('raw', key)));

/** A device with the keys it has for the chats, and the others it has seen. */
export async function device(id: string, { takesNew = true, known = new Map<string, Device>() } = {}): Promise<CallIdentity & { known: Map<string, Device> }> {
	const signs = await crypto.subtle.generateKey(SIGNS, false, ['sign', 'verify']) as CryptoKeyPair;
	const opens = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']) as CryptoKeyPair;
	return {
		known, device: { id, enc: await publicHalf(opens.publicKey), sign: await publicHalf(signs.publicKey) },
		sign: async (text) => toBase64(new Uint8Array(await crypto.subtle.sign(HASH, signs.privateKey, utf8(text)))),
		verify: async (sign, text, signature) => crypto.subtle.verify(HASH, await crypto.subtle.importKey('raw', fromBase64(sign) as Bytes, SIGNS, false, ['verify']), fromBase64(signature) as Bytes, utf8(text)),
		knows: (user, { id: theirs, enc, sign }) => {
			const before = known.get(`${user} ${theirs}`);
			return !before ? 'no' : before.enc === enc && before.sign === sign ? 'yes' : 'changed';
		},
		takesNew: () => takesNew,
		keep: async (user, one) => { known.set(`${user} ${one.id}`, one); }
	};
}

/** One end of the connection to the server. */
class Line {
	connected = true;
	readonly sent: { event: string; data: any }[] = [];
	private readonly listeners = new Map<string, Set<(data: any) => void>>();
	constructor(readonly id: string, private readonly up: (data: any) => void) {}
	on(event: string, listener: (data: any) => void) { this.listeners.set(event, (this.listeners.get(event) ?? new Set()).add(listener)); }
	off(event: string, listener: (data: any) => void) { this.listeners.get(event)?.delete(listener); }
	emit(event: string, data: any) { const said = JSON.parse(JSON.stringify(data)); this.sent.push({ event, data: said }); if (event === 'wabidb-media') this.up(said); }
	down(data: any) { for (const listener of [...(this.listeners.get('wabidb-media') ?? [])]) listener(JSON.parse(JSON.stringify(data))); }
}

export const SESSION = 'dm:user-1:user-2';
let busy = 0;
/** How often each of these was asked for. */
export const asked: Record<string, number> = {};
const starts = new Set<string>();
/** What something was locked with that had been used before, sent or not. Never anything. */
export const usedTwice: string[] = [];
for (const name of ['encrypt', 'decrypt', 'sign', 'verify', 'importKey', 'exportKey', 'generateKey', 'deriveBits'] as const) {
	const real = (crypto.subtle[name] as (...all: any[]) => Promise<any>).bind(crypto.subtle);
	Object.defineProperty(crypto.subtle, name, { configurable: true, value: (...all: any[]) => {
		busy++;
		asked[name] = (asked[name] ?? 0) + 1;
		if (name === 'encrypt') { const start = toBase64(new Uint8Array(all[0].iv)); if (starts.has(start)) usedTwice.push(start); else starts.add(start); }
		return real(...all).finally(() => { busy--; });
	} });
}
/** Until nothing is being worked out any more, however slow the computer is. */
export const settled = async (): Promise<void> => {
	for (let quiet = 0; quiet < 4; quiet = busy ? 0 : quiet + 1) await new Promise((done) => setTimeout(done, 0));
};

export interface Side {
	lock: CallLock; line: Line; wire: LockedWire; heard: Piece[]; views: LockView[]; records: boolean[]; begun: number;
	/** A piece of voice, or anything else that goes out. */
	send(piece: Partial<Piece>): void;
}

export class Call {
	now = 0;
	readonly sides: Side[] = [];
	/** What the server makes of a message; null: it keeps it. */
	passes: (data: any, from: number) => any = (data) => data;

	/** `who`: 0 rings, 1 is called. null as a device: it can keep no key. An app from before the lock takes no part in here.
	 *  `drawing`: how long it takes until a sign can be seen. */
	add(who: 0 | 1, identity: CallIdentity | null, { lockedBefore = false, drawing = (): unknown => undefined } = {}): Side {
		const views: LockView[] = [], heard: Piece[] = [], records: boolean[] = [];
		const lock = new CallLock(SESSION, `user-${who + 1}`, `user-${2 - who}`, who ? 'called' : 'caller',
			{ identity: Promise.resolve(identity), lockedBefore, show: (view) => { views.push(view); return drawing(); }, recording: (on) => { records.push(on); }, now: () => this.now });
		const side: Side = { lock, heard, views, records, begun: 0, line: null as any, wire: null as any, send: (piece) => side.wire.emit('wabidb-media', { sessionId: SESSION, userId: `${who + 1}`, kind: 'audio', seq: 0, ...piece }) };
		this.sides[who] = side;
		this.join(who);
		return side;
	}

	/** A connection, or the next one after the line had dropped. */
	join(who: 0 | 1, id = `socket-${who + 1}-${Math.random()}`): void {
		const side = this.sides[who];
		side.line = new Line(id, (data) => {
			const passed = this.passes({ ...data, userId: `${who + 1}`, senderSocket: id }, who);
			if (passed) this.sides[1 - who]?.line?.down(passed);
		});
		side.wire = new LockedWire(side.line, side.lock, () => { side.begun++; });
		side.wire.on('wabidb-media', (piece: Piece) => side.heard.push(piece));
	}

	/** Time passes, half a second at a time. */
	async wait(ms: number): Promise<void> {
		for (let gone = 0; gone < ms; gone += 500) {
			this.now += 500;
			for (const side of this.sides) side?.lock.tick();
			await settled();
		}
	}
}

/** A piece of a voice that says something: its payload in letters. */
export const spoken = (text: string): string => btoa(text);
/** What of somebody's voice and words came out at the other end. */
export const words = ({ heard }: Side): string[] => heard.filter((piece) => piece.payload).map((piece) => atob(piece.payload!));
