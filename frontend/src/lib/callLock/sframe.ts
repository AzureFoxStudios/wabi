/**
 * sframe.ts: one piece of a call under lock, the way RFC 9605 (SFrame) says, with its suite 0x0005: AES-256-GCM and SHA-512, with the
 * whole tag of 16 bytes. Nothing in here is our own making; the numbers of the standard are in standards.test.ts. What a call
 * puts inside, and whose key is whose, is said in callLock.ts.
 *
 *   base key of a sender --HKDF--> key and salt, for the one number (KID) that stands in the header
 *   piece on its way = header (KID, counter) + AES-GCM(key, salt XOR counter, header + words in the open, piece)
 *
 * The counter belongs to the caller. With one key no number may ever come twice: two pieces under the same number open each other.
 */

import { bigEndian, joined, utf8, type Bytes } from './bytes';

const SUITE = 0x0005;
const KEY_BYTES = 32;
const SALT_BYTES = 12;
const TAG_BITS = 128;

export interface FrameKey { readonly kid: number; readonly key: CryptoKey; readonly salt: Bytes }
export interface FrameHeader { readonly kid: number; readonly counter: number; readonly length: number }

async function derived(base: CryptoKey, what: string, kid: number, length: number): Promise<Bytes> {
	const info = joined(utf8(`SFrame 1.0 Secret ${what} `), bigEndian(kid, 8), bigEndian(SUITE, 2));
	// The standard has an empty salt here. To HMAC that is the same as one of zeros.
	return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-512', salt: new Uint8Array(64), info }, base, length * 8));
}

/** One and the same key never locks and opens: each sender has one of their own. */
export async function frameKey(baseKey: Bytes, kid: number, use: 'encrypt' | 'decrypt'): Promise<FrameKey> {
	const base = await crypto.subtle.importKey('raw', baseKey, 'HKDF', false, ['deriveBits']);
	const [key, salt] = await Promise.all([derived(base, 'key', kid, KEY_BYTES), derived(base, 'salt', kid, SALT_BYTES)]);
	return { kid, key: await crypto.subtle.importKey('raw', key, 'AES-GCM', false, [use]), salt };
}

/** The next base key of a sender (5.1). Nobody can work out the one before from it: whoever comes into a call and is given this one
 *  cannot open what went out until then, and the others work it out by themselves. */
export async function nextBaseKey(baseKey: Bytes): Promise<Bytes> {
	const base = await crypto.subtle.importKey('raw', baseKey, 'HKDF', false, ['deriveBits']);
	return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-512', salt: new Uint8Array(64), info: utf8('SFrame 1.0 Ratchet') }, base, 64 * 8));
}

/** Below 8 a number stands in the first byte itself, otherwise how many bytes it takes. */
function field(value: number): { bits: number; more: Bytes } {
	if (value < 8) return { bits: value, more: new Uint8Array(0) };
	let length = 1;
	while (value >= 256 ** length) length++;
	return { bits: 8 | (length - 1), more: bigEndian(value, length) };
}

export function writeHeader(kid: number, counter: number): Bytes {
	const first = field(kid), second = field(counter);
	return joined(Uint8Array.of((first.bits << 4) | second.bits), first.more, second.more);
}

/** null: it is cut short, or a number in it is larger than any that can be counted to here. */
export function readHeader(frame: Uint8Array): FrameHeader | null {
	if (!frame.length) return null;
	let at = 1;
	const read = (bits: number): number => {
		if (bits < 8) return bits;
		const end = at + (bits & 7) + 1;
		if (end > frame.length) return NaN;
		let value = 0;
		while (at < end) value = value * 256 + frame[at++];
		return value;
	};
	const kid = read(frame[0] >> 4), counter = read(frame[0] & 15);
	return Number.isSafeInteger(kid) && Number.isSafeInteger(counter) ? { kid, counter, length: at } : null;
}

function terms(salt: Bytes, counter: number, header: Uint8Array, inTheOpen: Uint8Array): AesGcmParams {
	const iv = bigEndian(counter, SALT_BYTES);
	for (let at = 0; at < SALT_BYTES; at++) iv[at] ^= salt[at];
	return { name: 'AES-GCM', iv, additionalData: joined(header, inTheOpen), tagLength: TAG_BITS };
}

/** `inTheOpen`: what everybody on the way can read, and nobody can change without this piece staying shut. */
export async function sealFrame({ kid, key, salt }: FrameKey, counter: number, inTheOpen: Uint8Array, piece: Bytes): Promise<Bytes> {
	const header = writeHeader(kid, counter);
	return joined(header, new Uint8Array(await crypto.subtle.encrypt(terms(salt, counter, header, inTheOpen), key, piece)));
}

/** null: it does not fit. Another key, or something was changed on the way. */
export async function openFrame({ key, salt }: FrameKey, { counter, length }: FrameHeader, inTheOpen: Uint8Array, frame: Bytes): Promise<Bytes | null> {
	try {
		return new Uint8Array(await crypto.subtle.decrypt(terms(salt, counter, frame.subarray(0, length), inTheOpen), key, frame.subarray(length)));
	} catch {
		return null;
	}
}
