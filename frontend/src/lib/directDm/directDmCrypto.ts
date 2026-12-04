/**
 * The extra post-quantum layer inside a direct DM's WebRTC data channel
 * (docs/plans/2026-12-01-direct-dm-when-server-down.md).
 *
 * DTLS already encrypts the channel with classical ephemeral ECDHE. When both signed codes say
 * `pq: true`, the offerer sends a fresh ML-KEM-768 public key inside that channel, the replier
 * encapsulates to it, and both derive one AES-256-GCM key per direction with HKDF-SHA-256.
 * The salt is a hash of the two signed codes, so the keys belong to this one pairing. Reading a
 * message then needs both DTLS and ML-KEM broken.
 *
 * ML-KEM comes from the browser's own WebCrypto (`encapsulateBits` / `decapsulateBits`). No
 * library is bundled; an engine without it simply reports no support.
 */
import { fromBase64Url, toBase64Url } from './directDmCodes';

export const DIRECT_KEM = 'ML-KEM-768';
const PUBLIC_KEY_BYTES = 1184;
const CIPHERTEXT_BYTES = 1088;
const SHARED_SECRET_BYTES = 32;
const PROTOCOL = 'wabi-direct-link-v1';
/** Frames per direction before the channel refuses to go on (a nonce must never repeat). */
const MAX_FRAMES = 2 ** 31;

export type DirectRole = 'offer' | 'answer';

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

/** TypeScript 6 types Uint8Array's buffer generically; WebCrypto accepts these at runtime. */
const buffer = (bytes: Uint8Array) => bytes as unknown as BufferSource;
/** The KEM usages are newer than TypeScript's DOM types. */
const KEM_PAIR_USAGES = ['encapsulateBits', 'decapsulateBits'] as unknown as KeyUsage[];
const KEM_PUBLIC_USAGES = ['encapsulateBits'] as unknown as KeyUsage[];

/** Raised for anything that means the channel can no longer be trusted. */
export class DirectSealError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'DirectSealError';
	}
}

type KemSubtle = SubtleCrypto & {
	encapsulateBits(algorithm: { name: string }, key: CryptoKey): Promise<{ sharedKey: ArrayBuffer; ciphertext: ArrayBuffer }>;
	decapsulateBits(algorithm: { name: string }, key: CryptoKey, ciphertext: BufferSource): Promise<ArrayBuffer>;
};

function kemSubtle(): KemSubtle | null {
	const subtle = globalThis.crypto?.subtle as KemSubtle | undefined;
	return subtle && typeof subtle.encapsulateBits === 'function' && typeof subtle.decapsulateBits === 'function' ? subtle : null;
}

let supportCheck: Promise<boolean> | null = null;

/** Whether this engine can do ML-KEM-768. Checked once with a real round trip. */
export function directKemSupported(): Promise<boolean> {
	supportCheck ??= (async () => {
		const subtle = kemSubtle();
		if (!subtle) return false;
		try {
			const pair = await subtle.generateKey({ name: DIRECT_KEM }, false, KEM_PAIR_USAGES) as CryptoKeyPair;
			const sealed = await subtle.encapsulateBits({ name: DIRECT_KEM }, pair.publicKey);
			const opened = new Uint8Array(await subtle.decapsulateBits({ name: DIRECT_KEM }, pair.privateKey, sealed.ciphertext));
			const expected = new Uint8Array(sealed.sharedKey);
			return opened.length === SHARED_SECRET_BYTES && opened.every((byte, i) => byte === expected[i]);
		} catch {
			return false;
		}
	})();
	return supportCheck;
}

export interface DirectKemKeyPair {
	publicKey: Uint8Array;
	decapsulate(ciphertext: Uint8Array): Promise<Uint8Array>;
}

/** A fresh ML-KEM-768 key pair for one pairing. The private half never leaves WebCrypto. */
export async function directKemKeyPair(): Promise<DirectKemKeyPair> {
	const subtle = kemSubtle();
	if (!subtle) throw new DirectSealError('ML-KEM is not available in this engine');
	const pair = await subtle.generateKey({ name: DIRECT_KEM }, false, KEM_PAIR_USAGES) as CryptoKeyPair;
	const publicKey = new Uint8Array(await subtle.exportKey('raw-public' as 'raw', pair.publicKey));
	return {
		publicKey,
		async decapsulate(ciphertext: Uint8Array): Promise<Uint8Array> {
			if (ciphertext.length !== CIPHERTEXT_BYTES) throw new DirectSealError('ML-KEM ciphertext has the wrong length');
			return new Uint8Array(await subtle.decapsulateBits({ name: DIRECT_KEM }, pair.privateKey, buffer(ciphertext)));
		}
	};
}

/** Encapsulate to the other side's ML-KEM-768 public key. */
export async function directKemEncapsulate(publicKey: Uint8Array): Promise<{ ciphertext: Uint8Array; sharedSecret: Uint8Array }> {
	const subtle = kemSubtle();
	if (!subtle) throw new DirectSealError('ML-KEM is not available in this engine');
	if (publicKey.length !== PUBLIC_KEY_BYTES) throw new DirectSealError('ML-KEM public key has the wrong length');
	const key = await subtle.importKey('raw-public' as 'raw', buffer(publicKey), { name: DIRECT_KEM }, true, KEM_PUBLIC_USAGES);
	const sealed = await subtle.encapsulateBits({ name: DIRECT_KEM }, key);
	return { ciphertext: new Uint8Array(sealed.ciphertext), sharedSecret: new Uint8Array(sealed.sharedKey) };
}

function direction(sender: DirectRole): 'o2a' | 'a2o' {
	return sender === 'offer' ? 'o2a' : 'a2o';
}

function nonce(sender: DirectRole, counter: number): Uint8Array {
	const bytes = new Uint8Array(12);
	bytes.set(encoder.encode(direction(sender)), 0); // 3 bytes, then a zero byte
	const view = new DataView(bytes.buffer);
	view.setUint32(4, Math.floor(counter / 2 ** 32));
	view.setUint32(8, counter >>> 0);
	return bytes;
}

function additionalData(sender: DirectRole): Uint8Array {
	return encoder.encode(`${PROTOCOL}|frame|${direction(sender)}`);
}

export interface SealedDirectFrame {
	n: number;
	c: string;
}

/**
 * One AES-256-GCM key per direction. Frames must arrive in exactly the order they were sent
 * (the data channel is reliable and ordered), so a replayed, dropped or reordered frame fails.
 */
export class SealedDirectChannel {
	private sent = 0;
	private received = 0;

	constructor(
		private readonly role: DirectRole,
		private readonly sendKey: CryptoKey,
		private readonly receiveKey: CryptoKey
	) {}

	async seal(plaintext: string): Promise<SealedDirectFrame> {
		if (this.sent >= MAX_FRAMES) throw new DirectSealError('Too many frames on one key');
		const n = this.sent++;
		const ciphertext = await crypto.subtle.encrypt(
			{ name: 'AES-GCM', iv: buffer(nonce(this.role, n)), additionalData: buffer(additionalData(this.role)) },
			this.sendKey,
			buffer(encoder.encode(plaintext))
		);
		return { n, c: toBase64Url(new Uint8Array(ciphertext)) };
	}

	async open(frame: { n?: unknown; c?: unknown }): Promise<string> {
		if (frame.n !== this.received || typeof frame.c !== 'string') throw new DirectSealError('Frame out of order');
		const peer: DirectRole = this.role === 'offer' ? 'answer' : 'offer';
		let clear: ArrayBuffer;
		try {
			clear = await crypto.subtle.decrypt(
				{ name: 'AES-GCM', iv: buffer(nonce(peer, frame.n as number)), additionalData: buffer(additionalData(peer)) },
				this.receiveKey,
				buffer(fromBase64Url(frame.c))
			);
		} catch {
			throw new DirectSealError('Frame did not open');
		}
		this.received += 1;
		try {
			return decoder.decode(clear);
		} catch {
			throw new DirectSealError('Frame is not text');
		}
	}
}

export interface DeriveDirectChannelInput {
	role: DirectRole;
	sharedSecret: Uint8Array;
	/** `directTranscriptSalt(offerPayloadJson, answerPayloadJson)`. */
	transcriptSalt: Uint8Array;
	kemPublicKey: Uint8Array;
	kemCiphertext: Uint8Array;
}

/** HKDF-SHA-256 from the ML-KEM secret to the two direction keys. */
export async function deriveDirectChannel(input: DeriveDirectChannelInput): Promise<SealedDirectChannel> {
	if (input.sharedSecret.length !== SHARED_SECRET_BYTES) throw new DirectSealError('Shared secret has the wrong length');
	if (input.transcriptSalt.length !== 32) throw new DirectSealError('Transcript salt has the wrong length');
	const exchange = new Uint8Array(input.kemPublicKey.length + input.kemCiphertext.length);
	exchange.set(input.kemPublicKey, 0);
	exchange.set(input.kemCiphertext, input.kemPublicKey.length);
	const exchangeHash = toBase64Url(new Uint8Array(await crypto.subtle.digest('SHA-256', buffer(exchange))));
	const ikm = await crypto.subtle.importKey('raw', buffer(input.sharedSecret), 'HKDF', false, ['deriveBits']);
	const bits = new Uint8Array(await crypto.subtle.deriveBits(
		{ name: 'HKDF', hash: 'SHA-256', salt: buffer(input.transcriptSalt), info: buffer(encoder.encode(`${PROTOCOL}|keys|${DIRECT_KEM}|${exchangeHash}`)) },
		ikm,
		512
	));
	const importAes = (bytes: Uint8Array, usage: KeyUsage) => crypto.subtle.importKey('raw', buffer(bytes), { name: 'AES-GCM' }, false, [usage]);
	const offerToAnswer = bits.slice(0, 32);
	const answerToOffer = bits.slice(32, 64);
	return input.role === 'offer'
		? new SealedDirectChannel('offer', await importAes(offerToAnswer, 'encrypt'), await importAes(answerToOffer, 'decrypt'))
		: new SealedDirectChannel('answer', await importAes(answerToOffer, 'encrypt'), await importAes(offerToAnswer, 'decrypt'));
}
