/**
 * hpke.ts: a few bytes for one device and no other, the way RFC 9180 (HPKE) says: base mode, DHKEM(P-256, HKDF-SHA256), HKDF-SHA256,
 * AES-256-GCM. A call hands its keys over with it. Every handing over has a key pair of its own and one message, so there is no
 * counter. Nothing in here is our own making; the numbers of the standard are in standards.test.ts.
 *
 * It says nothing about who sent it. That is what the signature around it is for (callKeys.ts).
 */

import { bigEndian, joined, utf8, type Bytes } from './bytes';

const KEM = 0x0010, KDF = 0x0001, AEAD = 0x0002;
const KEM_SUITE = joined(utf8('KEM'), bigEndian(KEM, 2));
const SUITE = joined(utf8('HPKE'), bigEndian(KEM, 2), bigEndian(KDF, 2), bigEndian(AEAD, 2));
const VERSION = utf8('HPKE-v1');
const NOTHING = new Uint8Array(0);
const CURVE = { name: 'ECDH', namedCurve: 'P-256' };
const HASH_BYTES = 32;

/** One of the two is for a call, and lives as long as it. The other one is made for one handing over. */
export const newKeyPair = (): Promise<CryptoKeyPair> => crypto.subtle.generateKey(CURVE, false, ['deriveBits']) as Promise<CryptoKeyPair>;
export const publicBytes = async (key: CryptoKey): Promise<Bytes> => new Uint8Array(await crypto.subtle.exportKey('raw', key));
/** Throws when these bytes are no point of the curve. */
export const publicKey = (bytes: Bytes): Promise<CryptoKey> => crypto.subtle.importKey('raw', bytes, CURVE, true, []);

async function mac(key: Bytes, ...text: Uint8Array[]): Promise<Bytes> {
	const ready = await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
	return new Uint8Array(await crypto.subtle.sign('HMAC', ready, joined(...text)));
}

const extract = (salt: Bytes | null, suite: Bytes, label: string, secret: Bytes): Promise<Bytes> =>
	mac(salt ?? new Uint8Array(HASH_BYTES), VERSION, suite, utf8(label), secret);

/** Nothing here is longer than one hash, so one round of the standard is all of it. */
const expand = async (secret: Bytes, suite: Bytes, label: string, info: Bytes, length: number): Promise<Bytes> =>
	(await mac(secret, bigEndian(length, 2), VERSION, suite, utf8(label), info, Uint8Array.of(1))).slice(0, length);

/** What both ends come to: the key and the nonce for the one message. */
async function agreed(mine: CryptoKey, theirs: CryptoKey, enc: Bytes, to: Bytes, info: Bytes): Promise<{ key: Bytes; nonce: Bytes }> {
	const dh = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: theirs }, mine, 256));
	const shared = await expand(await extract(null, KEM_SUITE, 'eae_prk', dh), KEM_SUITE, 'shared_secret', joined(enc, to), HASH_BYTES);
	const context = joined(NOTHING_BEFORE, await extract(null, SUITE, 'psk_id_hash', NOTHING), await extract(null, SUITE, 'info_hash', info));
	const secret = await extract(shared, SUITE, 'secret', NOTHING);
	const [key, nonce] = await Promise.all([expand(secret, SUITE, 'key', context, 32), expand(secret, SUITE, 'base_nonce', context, 12)]);
	return { key, nonce };
}
/** Base mode: no key was known to both before. */
const NOTHING_BEFORE = Uint8Array.of(0);

const terms = (nonce: Bytes, inTheOpen: Bytes): AesGcmParams => ({ name: 'AES-GCM', iv: nonce, additionalData: inTheOpen, tagLength: 128 });

/** `info` ties it to its place: what is handed over in one call opens in no other. `pair` is only for the numbers of the standard. */
export async function sealFor(to: Bytes, info: Bytes, secret: Bytes, inTheOpen: Bytes = NOTHING, pair?: CryptoKeyPair): Promise<{ enc: Bytes; ct: Bytes }> {
	const once = pair ?? await newKeyPair(), enc = await publicBytes(once.publicKey);
	const { key, nonce } = await agreed(once.privateKey, await publicKey(to), enc, to, info);
	const ready = await crypto.subtle.importKey('raw', key, 'AES-GCM', false, ['encrypt']);
	return { enc, ct: new Uint8Array(await crypto.subtle.encrypt(terms(nonce, inTheOpen), ready, secret)) };
}

/** null: not for this device, not for this place, or changed on the way. */
export async function openFor(mine: CryptoKeyPair, info: Bytes, enc: Bytes, ct: Bytes, inTheOpen: Bytes = NOTHING): Promise<Bytes | null> {
	try {
		const { key, nonce } = await agreed(mine.privateKey, await publicKey(enc), enc, await publicBytes(mine.publicKey), info);
		const ready = await crypto.subtle.importKey('raw', key, 'AES-GCM', false, ['decrypt']);
		return new Uint8Array(await crypto.subtle.decrypt(terms(nonce, inTheOpen), ready, ct));
	} catch {
		return null;
	}
}
