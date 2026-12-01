/**
 * Setup codes for a direct DM while the server is unreachable
 * (docs/plans/2026-12-01-direct-dm-when-server-down.md).
 *
 * A code carries one side's WebRTC description and is signed with that device's existing
 * encryption key. The other app accepts it only for this conversation and this pair of
 * people, within its lifetime, and only when the signature verifies against the key it
 * pinned for the sender's device. The signature covers the description, and the description
 * carries the DTLS certificate fingerprint, so whoever carries a code cannot put their own
 * connection in its place.
 *
 * Pure apart from WebCrypto and (De)CompressionStream: signing and checking are passed in, so
 * the rules can be tested without a browser or a device identity.
 */

export const DIRECT_CODE_PREFIX = 'WABI-DIRECT-1:';
/** A code works for this long after it is made. */
export const DIRECT_CODE_LIFETIME_MS = 10 * 60_000;
/** A received code may claim at most this lifetime, whatever its sender's clock says. */
export const DIRECT_CODE_MAX_LIFETIME_MS = 15 * 60_000;
/** How far in the future a received code may say it was made (the two clocks may differ). */
export const DIRECT_CODE_CLOCK_SKEW_MS = 2 * 60_000;
export const DIRECT_CODE_MAX_CHARS = 16_000;
const MAX_INFLATED_BYTES = 32_000;
const MAX_DESCRIPTION_CHARS = 16_000;

const CHANNEL_ID = /^[A-Za-z0-9_.:-]{1,128}$/;
const DEVICE_ID = /^[A-Za-z0-9_-]{1,80}$/;
const BASE64URL = /^[A-Za-z0-9_-]+$/;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
const NONCE_CHARS = 22; // 16 bytes
const HASH_CHARS = 43; // SHA-256

export type DirectCodeKind = 'offer' | 'answer';

export interface DirectCodePayload {
	v: 1;
	k: DirectCodeKind;
	/** The DM this code is for. */
	dm: string;
	from: { u: number; d: string };
	to: number;
	/** The sender's complete WebRTC description (all candidates; no trickle). */
	sdp: string;
	iat: number;
	exp: number;
	/** Offer only: random, so two offers are never the same bytes. */
	n?: string;
	/** Answer only: SHA-256 of the offer payload this replies to. */
	oh?: string;
	/** Whether the sender's app can do ML-KEM-768. Signed, so it cannot be stripped. */
	pq: boolean;
}

export type DirectCodeProblem =
	| 'malformed'
	| 'too-large'
	| 'wrong-kind'
	| 'wrong-conversation'
	| 'wrong-person'
	| 'expired'
	| 'not-yet-valid'
	| 'bad-description'
	| 'unknown-device'
	| 'bad-signature'
	| 'wrong-offer';

export class DirectCodeError extends Error {
	constructor(readonly problem: DirectCodeProblem) {
		super(`Direct code refused: ${problem}`);
		this.name = 'DirectCodeError';
	}
}

/** Signs one payload string with this device's key (e2ee.ts adds the domain prefix). */
export type SignDirectPayload = (payload: string) => Promise<string>;
/** Checks a signature against the key pinned for that person's device. */
export type VerifyDirectPayload = (
	userId: number,
	deviceId: string,
	payload: string,
	signature: string
) => Promise<'ok' | 'unknown-device' | 'bad-signature'>;

const encoder = new TextEncoder();

/** TypeScript 6 types Uint8Array's buffer generically; WebCrypto and Blob accept these at runtime. */
const buffer = (bytes: Uint8Array) => bytes as unknown as BufferSource & BlobPart;

export function toBase64Url(bytes: Uint8Array): string {
	let binary = '';
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function fromBase64Url(text: string): Uint8Array {
	if (!BASE64URL.test(text)) throw new DirectCodeError('malformed');
	const binary = atob(text.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (text.length % 4)) % 4));
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
	return bytes;
}

async function sha256(bytes: Uint8Array): Promise<Uint8Array> {
	return new Uint8Array(await crypto.subtle.digest('SHA-256', buffer(bytes)));
}

/** SHA-256 of a payload string, base64url. A reply names its offer by this. */
export async function directPayloadHash(payloadJson: string): Promise<string> {
	return toBase64Url(await sha256(encoder.encode(payloadJson)));
}

/**
 * Salt for the inner key derivation: both signed payloads, length-prefixed so no two
 * different pairs can produce the same input.
 */
export async function directTranscriptSalt(offerJson: string, answerJson: string): Promise<Uint8Array> {
	return sha256(encoder.encode(`wabi-direct-link-v1|transcript|${offerJson.length}:${offerJson}|${answerJson.length}:${answerJson}`));
}

async function deflate(text: string): Promise<Uint8Array> {
	const stream = new Blob([encoder.encode(text)]).stream().pipeThrough(new CompressionStream('deflate-raw'));
	return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function inflate(bytes: Uint8Array, limit: number): Promise<string> {
	const reader = new Blob([buffer(bytes)]).stream().pipeThrough(new DecompressionStream('deflate-raw')).getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		total += value.byteLength;
		if (total > limit) {
			await reader.cancel().catch(() => {});
			throw new DirectCodeError('too-large');
		}
		chunks.push(value);
	}
	const all = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		all.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return new TextDecoder('utf-8', { fatal: true }).decode(all);
}

/**
 * Whether a WebRTC description is acceptable here: a SHA-256 DTLS fingerprint, a data
 * channel, and no audio or video.
 */
export function directDescriptionAcceptable(sdp: unknown): sdp is string {
	if (typeof sdp !== 'string' || sdp.length === 0 || sdp.length > MAX_DESCRIPTION_CHARS) return false;
	if (!/^a=fingerprint:sha-256 (?:[0-9A-F]{2}:){31}[0-9A-F]{2}\r?$/im.test(sdp)) return false;
	if (!/^m=application /m.test(sdp)) return false;
	return !/^m=(?:audio|video) /m.test(sdp);
}

function positiveInteger(value: unknown): value is number {
	return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

/** Strict shape check: exactly these fields, of these types. Anything else is malformed. */
function parsePayload(payloadJson: string): DirectCodePayload {
	let value: any;
	try {
		value = JSON.parse(payloadJson);
	} catch {
		throw new DirectCodeError('malformed');
	}
	if (!value || typeof value !== 'object' || Array.isArray(value)) throw new DirectCodeError('malformed');
	const kind = value.k;
	if (kind !== 'offer' && kind !== 'answer') throw new DirectCodeError('malformed');
	const allowed = new Set(['v', 'k', 'dm', 'from', 'to', 'sdp', 'iat', 'exp', 'pq', kind === 'offer' ? 'n' : 'oh']);
	for (const key of Object.keys(value)) if (!allowed.has(key)) throw new DirectCodeError('malformed');
	const from = value.from;
	const fromOk = from && typeof from === 'object' && !Array.isArray(from) &&
		Object.keys(from).every((key) => key === 'u' || key === 'd') &&
		positiveInteger(from.u) && typeof from.d === 'string' && DEVICE_ID.test(from.d);
	const extraOk = kind === 'offer'
		? typeof value.n === 'string' && value.n.length === NONCE_CHARS && BASE64URL.test(value.n)
		: typeof value.oh === 'string' && value.oh.length === HASH_CHARS && BASE64URL.test(value.oh);
	if (
		value.v !== 1 || typeof value.dm !== 'string' || !CHANNEL_ID.test(value.dm) || !fromOk ||
		!positiveInteger(value.to) || typeof value.sdp !== 'string' ||
		!Number.isSafeInteger(value.iat) || !Number.isSafeInteger(value.exp) ||
		typeof value.pq !== 'boolean' || !extraOk
	) {
		throw new DirectCodeError('malformed');
	}
	return value as DirectCodePayload;
}

export interface CreateDirectCodeInput {
	kind: DirectCodeKind;
	dm: string;
	from: { u: number; d: string };
	to: number;
	sdp: string;
	pq: boolean;
	/** Required for an answer: `directPayloadHash` of the offer payload. */
	offerHash?: string;
	now?: number;
	/** Tests only; normally random. */
	nonce?: string;
}

/** Build and sign a code. Throws on misuse, so a bad code is never handed to a person. */
export async function createDirectCode(
	input: CreateDirectCodeInput,
	sign: SignDirectPayload
): Promise<{ code: string; payload: DirectCodePayload; payloadJson: string }> {
	if (!CHANNEL_ID.test(input.dm) || !positiveInteger(input.from.u) || !DEVICE_ID.test(input.from.d) || !positiveInteger(input.to) || input.from.u === input.to) {
		throw new TypeError('Direct code: invalid conversation or people');
	}
	if (!directDescriptionAcceptable(input.sdp)) throw new TypeError('Direct code: unacceptable WebRTC description');
	const now = input.now ?? Date.now();
	const payload: DirectCodePayload = {
		v: 1,
		k: input.kind,
		dm: input.dm,
		from: { u: input.from.u, d: input.from.d },
		to: input.to,
		sdp: input.sdp,
		iat: now,
		exp: now + DIRECT_CODE_LIFETIME_MS,
		pq: Boolean(input.pq)
	};
	if (input.kind === 'offer') {
		payload.n = input.nonce ?? toBase64Url(crypto.getRandomValues(new Uint8Array(16)));
	} else {
		if (!input.offerHash || input.offerHash.length !== HASH_CHARS) throw new TypeError('Direct code: an answer needs its offer hash');
		payload.oh = input.offerHash;
	}
	const payloadJson = JSON.stringify(payload);
	const signature = await sign(payloadJson);
	const code = DIRECT_CODE_PREFIX + toBase64Url(await deflate(JSON.stringify({ p: payloadJson, s: signature })));
	if (code.length > DIRECT_CODE_MAX_CHARS) throw new DirectCodeError('too-large');
	return { code, payload, payloadJson };
}

export interface DirectCodeExpectation {
	kind: DirectCodeKind;
	/** This conversation. */
	dm: string;
	/** This account's user id. */
	me: number;
	/** The other person in this DM. */
	peer: number;
	/** Required when reading an answer: the hash of the offer this app is waiting on. */
	offerHash?: string;
	now?: number;
}

/** Decode, check and verify a pasted code. Throws DirectCodeError naming the first problem. */
export async function readDirectCode(
	code: string,
	expect: DirectCodeExpectation,
	verify: VerifyDirectPayload
): Promise<{ payload: DirectCodePayload; payloadJson: string }> {
	// Pasted codes may arrive wrapped across lines or with spaces from a messenger.
	const compact = typeof code === 'string' ? code.replace(/\s+/g, '') : '';
	if (compact.length > DIRECT_CODE_MAX_CHARS) throw new DirectCodeError('too-large');
	if (!compact.startsWith(DIRECT_CODE_PREFIX)) throw new DirectCodeError('malformed');

	let envelopeText: string;
	try {
		envelopeText = await inflate(fromBase64Url(compact.slice(DIRECT_CODE_PREFIX.length)), MAX_INFLATED_BYTES);
	} catch (error) {
		if (error instanceof DirectCodeError) throw error;
		throw new DirectCodeError('malformed');
	}
	let envelope: any;
	try {
		envelope = JSON.parse(envelopeText);
	} catch {
		throw new DirectCodeError('malformed');
	}
	if (
		!envelope || typeof envelope !== 'object' || Array.isArray(envelope) ||
		Object.keys(envelope).some((key) => key !== 'p' && key !== 's') ||
		typeof envelope.p !== 'string' || typeof envelope.s !== 'string' ||
		envelope.s.length > 200 || !BASE64.test(envelope.s)
	) {
		throw new DirectCodeError('malformed');
	}
	const payloadJson: string = envelope.p;
	const payload = parsePayload(payloadJson);

	if (payload.k !== expect.kind) throw new DirectCodeError('wrong-kind');
	if (payload.dm !== expect.dm) throw new DirectCodeError('wrong-conversation');
	if (payload.to !== expect.me || payload.from.u !== expect.peer) throw new DirectCodeError('wrong-person');
	const now = expect.now ?? Date.now();
	if (payload.exp <= payload.iat || payload.exp - payload.iat > DIRECT_CODE_MAX_LIFETIME_MS) throw new DirectCodeError('malformed');
	if (payload.iat > now + DIRECT_CODE_CLOCK_SKEW_MS) throw new DirectCodeError('not-yet-valid');
	if (payload.exp <= now) throw new DirectCodeError('expired');
	if (!directDescriptionAcceptable(payload.sdp)) throw new DirectCodeError('bad-description');
	if (payload.k === 'answer' && payload.oh !== expect.offerHash) throw new DirectCodeError('wrong-offer');

	const verdict = await verify(payload.from.u, payload.from.d, payloadJson, envelope.s);
	if (verdict === 'unknown-device') throw new DirectCodeError('unknown-device');
	if (verdict !== 'ok') throw new DirectCodeError('bad-signature');
	return { payload, payloadJson };
}
