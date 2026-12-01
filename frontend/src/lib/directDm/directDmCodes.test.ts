/**
 * Direct DM setup codes: who may use a code, for how long, and that nothing in it can be
 * changed without the signature failing. Signing uses real P-256 keys standing in for each
 * person's pinned device (e2ee.ts adds the same domain prefix in the app).
 */
import { describe, expect, test } from 'bun:test';
import {
	DIRECT_CODE_LIFETIME_MS,
	DIRECT_CODE_MAX_CHARS,
	DIRECT_CODE_PREFIX,
	DirectCodeError,
	createDirectCode,
	directDescriptionAcceptable,
	directPayloadHash,
	directTranscriptSalt,
	readDirectCode,
	toBase64Url,
	fromBase64Url,
	type DirectCodeProblem,
	type VerifyDirectPayload
} from './directDmCodes';

const subtle = globalThis.crypto.subtle;
const encoder = new TextEncoder();
const DOMAIN = 'wabi-direct-link-v1|';
const DM = 'dm-user-2-user-3';
const ALICE = 2;
const BOB = 3;
const MALLORY = 9;
const NOW = 1_800_000_000_000;

type Device = { userId: number; deviceId: string; pair: CryptoKeyPair };
async function device(userId: number, deviceId: string): Promise<Device> {
	return { userId, deviceId, pair: await subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']) };
}
const alice = await device(ALICE, 'd_alice');
const bob = await device(BOB, 'd_bob');
const mallory = await device(MALLORY, 'd_mallory');

function b64(bytes: ArrayBuffer): string {
	return Buffer.from(new Uint8Array(bytes)).toString('base64');
}
const signer = (who: Device, prefix = DOMAIN) => async (payload: string) =>
	b64(await subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, who.pair.privateKey, encoder.encode(prefix + payload)));

/** What the receiving device pinned: user + device id -> signing key. */
function verifierPinning(...devices: Device[]): VerifyDirectPayload {
	return async (userId, deviceId, payload, signature) => {
		const pinned = devices.find((entry) => entry.userId === userId && entry.deviceId === deviceId);
		if (!pinned) return 'unknown-device';
		const ok = await subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, pinned.pair.publicKey,
			Buffer.from(signature, 'base64'), encoder.encode(DOMAIN + payload)).catch(() => false);
		return ok ? 'ok' : 'bad-signature';
	};
}
const bobVerifies = verifierPinning(alice);
const aliceVerifies = verifierPinning(bob);

const FINGERPRINT = Array.from({ length: 32 }, (_, i) => (i * 7 % 256).toString(16).toUpperCase().padStart(2, '0')).join(':');
function description(over: { media?: string; fingerprint?: string | null } = {}): string {
	return [
		'v=0', 'o=- 4611731400430051336 2 IN IP4 127.0.0.1', 's=-', 't=0 0', 'a=group:BUNDLE 0',
		over.media ?? 'm=application 9 UDP/DTLS/SCTP webrtc-datachannel', 'c=IN IP4 0.0.0.0',
		'a=candidate:1 1 udp 2113937151 192.168.1.10 54400 typ host generation 0',
		'a=ice-ufrag:abcd', 'a=ice-pwd:abcdefghijklmnopqrstuvwx',
		...(over.fingerprint === null ? [] : [`a=fingerprint:sha-256 ${over.fingerprint ?? FINGERPRINT}`]),
		'a=setup:actpass', 'a=mid:0', 'a=sctp-port:5000', ''
	].join('\r\n');
}

const offerFromAlice = (over: Partial<Parameters<typeof createDirectCode>[0]> = {}, sign = signer(alice)) =>
	createDirectCode({ kind: 'offer', dm: DM, from: { u: ALICE, d: alice.deviceId }, to: BOB, sdp: description(), pq: true, now: NOW, ...over }, sign);
const bobExpectsOffer = { kind: 'offer' as const, dm: DM, me: BOB, peer: ALICE, now: NOW + 1000 };

async function refusal(promise: Promise<unknown>): Promise<DirectCodeProblem | 'accepted' | string> {
	try {
		await promise;
		return 'accepted';
	} catch (error) {
		return error instanceof DirectCodeError ? error.problem : `other: ${(error as Error).message}`;
	}
}

/** Rebuild a code from a changed payload while keeping the original signature (a forgery). */
async function withPayload(code: string, change: (payload: any) => void, signature?: string): Promise<string> {
	const envelope = await open(code);
	const payload = JSON.parse(envelope.p);
	change(payload);
	return seal({ p: JSON.stringify(payload), s: signature ?? envelope.s });
}
async function open(code: string): Promise<{ p: string; s: string }> {
	const stream = new Blob([fromBase64Url(code.slice(DIRECT_CODE_PREFIX.length)) as unknown as BlobPart]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
	return JSON.parse(await new Response(stream).text());
}
async function seal(envelope: unknown): Promise<string> {
	const stream = new Blob([encoder.encode(JSON.stringify(envelope))]).stream().pipeThrough(new CompressionStream('deflate-raw'));
	return DIRECT_CODE_PREFIX + toBase64Url(new Uint8Array(await new Response(stream).arrayBuffer()));
}

describe('a code reaches the right person intact', () => {
	test('an offer made by Alice is accepted by Bob with every field intact', async () => {
		const made = await offerFromAlice();
		expect(made.code.startsWith(DIRECT_CODE_PREFIX)).toBe(true);
		expect(made.code.length).toBeLessThan(DIRECT_CODE_MAX_CHARS);
		const read = await readDirectCode(made.code, bobExpectsOffer, bobVerifies);
		expect(read.payloadJson).toBe(made.payloadJson);
		expect(read.payload).toMatchObject({ v: 1, k: 'offer', dm: DM, from: { u: ALICE, d: alice.deviceId }, to: BOB, pq: true, iat: NOW, exp: NOW + DIRECT_CODE_LIFETIME_MS });
		expect(read.payload.n).toHaveLength(22);
	});

	test('a reply is accepted only for the offer it names', async () => {
		const offer = await offerFromAlice();
		const offerHash = await directPayloadHash(offer.payloadJson);
		const answer = await createDirectCode({ kind: 'answer', dm: DM, from: { u: BOB, d: bob.deviceId }, to: ALICE, sdp: description(), pq: false, offerHash, now: NOW + 5000 }, signer(bob));
		const expectAnswer = { kind: 'answer' as const, dm: DM, me: ALICE, peer: BOB, offerHash, now: NOW + 6000 };
		expect((await readDirectCode(answer.code, expectAnswer, aliceVerifies)).payload).toMatchObject({ k: 'answer', oh: offerHash, pq: false });

		const otherOffer = await offerFromAlice();
		expect(await refusal(readDirectCode(answer.code, { ...expectAnswer, offerHash: await directPayloadHash(otherOffer.payloadJson) }, aliceVerifies))).toBe('wrong-offer');
	});

	test('a code pasted with line breaks and spaces from a messenger still reads', async () => {
		const { code } = await offerFromAlice();
		const wrapped = code.match(/.{1,60}/g)!.join('\n  ');
		expect(await refusal(readDirectCode(` ${wrapped}\n`, bobExpectsOffer, bobVerifies))).toBe('accepted');
	});

	test('the transcript salt changes with either payload and cannot be shifted across the boundary', async () => {
		const a = await directTranscriptSalt('{"x":1}', '{"y":2}');
		expect(a).toHaveLength(32);
		expect(toBase64Url(a)).not.toBe(toBase64Url(await directTranscriptSalt('{"x":1}', '{"y":3}')));
		expect(toBase64Url(await directTranscriptSalt('ab', 'c'))).not.toBe(toBase64Url(await directTranscriptSalt('a', 'bc')));
	});
});

describe('who may use a code', () => {
	test('a code for another conversation, another person, or of the other kind is refused', async () => {
		const { code } = await offerFromAlice();
		expect(await refusal(readDirectCode(code, { ...bobExpectsOffer, dm: 'dm-user-3-user-9' }, bobVerifies))).toBe('wrong-conversation');
		expect(await refusal(readDirectCode(code, { ...bobExpectsOffer, me: MALLORY }, bobVerifies))).toBe('wrong-person');
		expect(await refusal(readDirectCode(code, { ...bobExpectsOffer, peer: MALLORY }, bobVerifies))).toBe('wrong-person');
		expect(await refusal(readDirectCode(code, { ...bobExpectsOffer, kind: 'answer', offerHash: 'x'.repeat(43) }, bobVerifies))).toBe('wrong-kind');
	});

	test('a code from a device Bob never pinned cannot be checked, so it is refused', async () => {
		const { code } = await offerFromAlice({ from: { u: ALICE, d: 'd_new_laptop' } });
		expect(await refusal(readDirectCode(code, bobExpectsOffer, bobVerifies))).toBe('unknown-device');
	});

	test('Mallory cannot sign as Alice\'s device', async () => {
		const forged = await offerFromAlice({}, signer(mallory));
		expect(await refusal(readDirectCode(forged.code, bobExpectsOffer, bobVerifies))).toBe('bad-signature');
	});

	test('a signature without the direct-link prefix does not verify (no cross-use with other signed formats)', async () => {
		const unprefixed = await offerFromAlice({}, signer(alice, ''));
		expect(await refusal(readDirectCode(unprefixed.code, bobExpectsOffer, bobVerifies))).toBe('bad-signature');
		const messageDomain = await offerFromAlice({}, signer(alice, 'wabi-e2ee-v1|'));
		expect(await refusal(readDirectCode(messageDomain.code, bobExpectsOffer, bobVerifies))).toBe('bad-signature');
	});
});

describe('nothing in a code can be changed', () => {
	const changes: Array<[string, (payload: any) => void]> = [
		['the connection description (someone else\'s DTLS certificate)', (p) => { p.sdp = p.sdp.replace(FINGERPRINT, FINGERPRINT.replace(/^../, 'FF')); }],
		['the post-quantum flag (a downgrade)', (p) => { p.pq = false; }],
		['the expiry', (p) => { p.exp += 60_000; }],
		['the sending device', (p) => { p.from.d = 'd_alice'; p.n = 'A'.repeat(22); }]
	];
	for (const [what, change] of changes) {
		test(what, async () => {
			const { code } = await offerFromAlice();
			expect(await refusal(readDirectCode(await withPayload(code, change), bobExpectsOffer, bobVerifies))).toBe('bad-signature');
		});
	}

	test('an extra field is refused even when properly signed', async () => {
		const { code } = await offerFromAlice();
		const envelope = await open(code);
		const payload = JSON.stringify({ ...JSON.parse(envelope.p), extra: 'x' });
		const resigned = await seal({ p: payload, s: await signer(alice)(payload) });
		expect(await refusal(readDirectCode(resigned, bobExpectsOffer, bobVerifies))).toBe('malformed');
	});
});

describe('how long a code works', () => {
	test('it works for ten minutes and not after', async () => {
		const { code } = await offerFromAlice();
		expect(await refusal(readDirectCode(code, { ...bobExpectsOffer, now: NOW + DIRECT_CODE_LIFETIME_MS - 1 }, bobVerifies))).toBe('accepted');
		expect(await refusal(readDirectCode(code, { ...bobExpectsOffer, now: NOW + DIRECT_CODE_LIFETIME_MS }, bobVerifies))).toBe('expired');
	});

	test('a code dated well in the future, or claiming a long life, is refused', async () => {
		const future = await offerFromAlice({ now: NOW + 3 * 60_000 });
		expect(await refusal(readDirectCode(future.code, bobExpectsOffer, bobVerifies))).toBe('not-yet-valid');
		const skewed = await offerFromAlice({ now: NOW + 60_000 });
		expect(await refusal(readDirectCode(skewed.code, bobExpectsOffer, bobVerifies))).toBe('accepted');

		const { code } = await offerFromAlice();
		const envelope = await open(code);
		const payload = JSON.stringify({ ...JSON.parse(envelope.p), exp: NOW + 16 * 60_000 });
		const longLived = await seal({ p: payload, s: await signer(alice)(payload) });
		expect(await refusal(readDirectCode(longLived, bobExpectsOffer, bobVerifies))).toBe('malformed');
	});
});

describe('what a code may carry', () => {
	test('only a data channel with a SHA-256 DTLS fingerprint', () => {
		expect(directDescriptionAcceptable(description())).toBe(true);
		expect(directDescriptionAcceptable(description({ fingerprint: null }))).toBe(false);
		expect(directDescriptionAcceptable(description({ media: 'm=audio 9 UDP/TLS/RTP/SAVPF 111' }))).toBe(false);
		expect(directDescriptionAcceptable(description().replace('m=application', 'm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\nm=video'))).toBe(false);
		expect(directDescriptionAcceptable(description().replace('sha-256', 'sha-1'))).toBe(false);
		expect(directDescriptionAcceptable(42)).toBe(false);
	});

	test('a signed code whose description carries audio is refused, and the app never makes one', async () => {
		const { code } = await offerFromAlice();
		const envelope = await open(code);
		const payload = JSON.stringify({ ...JSON.parse(envelope.p), sdp: description({ media: 'm=audio 9 UDP/TLS/RTP/SAVPF 111' }) });
		const withAudio = await seal({ p: payload, s: await signer(alice)(payload) });
		expect(await refusal(readDirectCode(withAudio, bobExpectsOffer, bobVerifies))).toBe('bad-description');
		expect(await refusal(offerFromAlice({ sdp: description({ media: 'm=audio 9 UDP/TLS/RTP/SAVPF 111' }) }))).toBe('other: Direct code: unacceptable WebRTC description');
	});

	test('junk, oversized codes and decompression bombs are refused before any signature work', async () => {
		let verified = 0;
		const counting: VerifyDirectPayload = async (...args) => { verified += 1; return bobVerifies(...args); };
		for (const junk of ['', 'hello', `${DIRECT_CODE_PREFIX}!!!`, `${DIRECT_CODE_PREFIX}AAAA`, 'WABI-DIRECT-2:abc']) {
			expect(await refusal(readDirectCode(junk, bobExpectsOffer, counting))).toBe('malformed');
		}
		expect(await refusal(readDirectCode(DIRECT_CODE_PREFIX + 'A'.repeat(DIRECT_CODE_MAX_CHARS), bobExpectsOffer, counting))).toBe('too-large');
		const bomb = await seal({ p: 'x'.repeat(200_000), s: 'AAAA' });
		expect(bomb.length).toBeLessThan(DIRECT_CODE_MAX_CHARS);
		expect(await refusal(readDirectCode(bomb, bobExpectsOffer, counting))).toBe('too-large');
		expect(verified).toBe(0);
	});

	test('the app refuses to make a code for itself or with an invalid conversation', async () => {
		expect(await refusal(offerFromAlice({ to: ALICE }))).toBe('other: Direct code: invalid conversation or people');
		expect(await refusal(offerFromAlice({ dm: 'dm with spaces' }))).toBe('other: Direct code: invalid conversation or people');
		expect(await refusal(createDirectCode({ kind: 'answer', dm: DM, from: { u: BOB, d: bob.deviceId }, to: ALICE, sdp: description(), pq: true }, signer(bob))))
			.toBe('other: Direct code: an answer needs its offer hash');
	});
});
