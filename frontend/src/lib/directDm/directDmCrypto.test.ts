/**
 * The inner ML-KEM layer: both sides derive the same pair of keys, a frame opens only on the
 * other side, in order, once, and anything else ends the channel. Uses the runtime's real
 * WebCrypto ML-KEM-768 (Bun has it; so does the bundled Chromium).
 */
import { describe, expect, test } from 'bun:test';
import { directTranscriptSalt, toBase64Url, fromBase64Url } from './directDmCodes';
import {
	DirectSealError,
	deriveDirectChannel,
	directKemEncapsulate,
	directKemKeyPair,
	directKemSupported,
	type SealedDirectChannel
} from './directDmCrypto';

const OFFER_JSON = '{"v":1,"k":"offer","n":"A"}';
const ANSWER_JSON = '{"v":1,"k":"answer","oh":"B"}';

async function pairing(saltFor = { offer: OFFER_JSON, answer: ANSWER_JSON }) {
	const offerer = await directKemKeyPair();
	const { ciphertext, sharedSecret } = await directKemEncapsulate(offerer.publicKey);
	const offererSecret = await offerer.decapsulate(ciphertext);
	const salt = await directTranscriptSalt(OFFER_JSON, ANSWER_JSON);
	const answer = await deriveDirectChannel({ role: 'answer', sharedSecret, transcriptSalt: salt, kemPublicKey: offerer.publicKey, kemCiphertext: ciphertext });
	const offer = await deriveDirectChannel({
		role: 'offer', sharedSecret: offererSecret, kemPublicKey: offerer.publicKey, kemCiphertext: ciphertext,
		transcriptSalt: await directTranscriptSalt(saltFor.offer, saltFor.answer)
	});
	return { offer, answer, offerer, ciphertext };
}

async function refused(promise: Promise<unknown>): Promise<string> {
	try {
		await promise;
		return 'opened';
	} catch (error) {
		return error instanceof DirectSealError ? error.message : `other: ${(error as Error).message}`;
	}
}

describe('ML-KEM in this runtime', () => {
	test('is supported, with the standard sizes', async () => {
		expect(await directKemSupported()).toBe(true);
		const pair = await directKemKeyPair();
		expect(pair.publicKey).toHaveLength(1184);
		const { ciphertext, sharedSecret } = await directKemEncapsulate(pair.publicKey);
		expect(ciphertext).toHaveLength(1088);
		expect(sharedSecret).toHaveLength(32);
		expect(toBase64Url(await pair.decapsulate(ciphertext))).toBe(toBase64Url(sharedSecret));
	});

	test('wrong-sized keys and ciphertexts are refused before WebCrypto sees them', async () => {
		const pair = await directKemKeyPair();
		expect(await refused(directKemEncapsulate(pair.publicKey.slice(1)))).toBe('ML-KEM public key has the wrong length');
		expect(await refused(pair.decapsulate(new Uint8Array(10)))).toBe('ML-KEM ciphertext has the wrong length');
	});
});

describe('the sealed channel', () => {
	test('both directions open on the other side only', async () => {
		const { offer, answer } = await pairing();
		expect(await answer.open(await offer.seal('hello from the offerer'))).toBe('hello from the offerer');
		expect(await offer.open(await answer.seal('hello back'))).toBe('hello back');
		// A frame does not open on the side that sent it (each direction has its own key).
		const fresh = await pairing();
		const own = await fresh.offer.seal('mine');
		expect(own.n).toBe(0);
		expect(await refused(fresh.offer.open(own))).toBe('Frame did not open');
	});

	test('a replayed, skipped or reordered frame ends the channel', async () => {
		const { offer, answer } = await pairing();
		const first = await offer.seal('1');
		const second = await offer.seal('2');
		const third = await offer.seal('3');
		expect(await refused(answer.open(second))).toBe('Frame out of order');
		expect(await answer.open(first)).toBe('1');
		expect(await refused(answer.open(first))).toBe('Frame out of order');
		expect(await answer.open(second)).toBe('2');
		expect(await answer.open(third)).toBe('3');
	});

	test('a changed byte, or a frame relabelled with another counter, does not open', async () => {
		const { offer, answer } = await pairing();
		const frame = await offer.seal('do not touch');
		const bytes = fromBase64Url(frame.c);
		bytes[3] ^= 1;
		expect(await refused(answer.open({ n: frame.n, c: toBase64Url(bytes) }))).toBe('Frame did not open');
		// The counter was not advanced by the failure, so the genuine frame still opens.
		expect(await answer.open(frame)).toBe('do not touch');
		const next = await offer.seal('second');
		expect(await refused(answer.open({ n: 2, c: next.c }))).toBe('Frame out of order');
		expect(await refused(answer.open({ n: 1, c: frame.c }))).toBe('Frame did not open');
	});

	test('keys are bound to the two signed codes: a different transcript gives keys that do not match', async () => {
		const { offer, answer } = await pairing({ offer: OFFER_JSON, answer: '{"v":1,"k":"answer","oh":"C"}' });
		expect(await refused(answer.open(await offer.seal('x')))).toBe('Frame did not open');
	});

	test('a channel derived from someone else\'s ML-KEM exchange cannot read this one', async () => {
		const real = await pairing();
		const other = await pairing();
		const frame = await real.offer.seal('only for the real answerer');
		expect(await refused(other.answer.open(frame))).toBe('Frame did not open');
	});

	test('derivation refuses inputs of the wrong size', async () => {
		const { offerer, ciphertext } = await pairing();
		const salt = await directTranscriptSalt(OFFER_JSON, ANSWER_JSON);
		expect(await refused(deriveDirectChannel({ role: 'offer', sharedSecret: new Uint8Array(16), transcriptSalt: salt, kemPublicKey: offerer.publicKey, kemCiphertext: ciphertext })))
			.toBe('Shared secret has the wrong length');
		expect(await refused(deriveDirectChannel({ role: 'offer', sharedSecret: new Uint8Array(32), transcriptSalt: salt.slice(1), kemPublicKey: offerer.publicKey, kemCiphertext: ciphertext })))
			.toBe('Transcript salt has the wrong length');
	});

	test('a frame that is not text, or not a frame, is refused', async () => {
		const { answer } = await pairing();
		for (const junk of [{}, { n: 0 }, { n: '0', c: 'AAAA' }, { n: 0, c: '!!' }]) {
			expect(await refused(answer.open(junk as Parameters<SealedDirectChannel['open']>[0]))).not.toBe('opened');
		}
	});
});
