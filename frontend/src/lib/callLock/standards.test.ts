// The numbers that the two standards give for checking: RFC 9605 (C.1 and C.3, suite 0x0005) and RFC 9180 (base mode, P-256,
// HKDF-SHA256, AES-256-GCM, first message). Whatever another program makes of the same key has to come out here too.
import { describe, expect, test } from 'bun:test';
import { hkdfSync } from 'node:crypto';
import { joined, type Bytes } from './bytes';
import { openFor, sealFor } from './hpke';
import { frameKey, nextBaseKey, openFrame, readHeader, sealFrame, writeHeader } from './sframe';

const hex = (text: string): Bytes => Uint8Array.from(text.match(/../g) ?? [], pair => parseInt(pair, 16));
const shown = (bytes: Uint8Array | null): string | null => bytes && [...bytes].map(one => one.toString(16).padStart(2, '0')).join('');

describe('RFC 9605', () => {
	const headers: [number, number, string][] = [
		[0, 0, '00'], [0, 1, '01'], [0, 0xff, '08ff'], [0, 0x100, '090100'], [0, 0xffff, '09ffff'], [0, 0x10000, '0a010000'],
		[0, 0xffffff, '0affffff'], [0, 0x1000000, '0b01000000'], [0, 0xffffffff, '0bffffffff'], [0, 0x100000000, '0c0100000000'],
		[0, 0xffffffffffff, '0dffffffffffff'], [1, 0, '10'], [1, 1, '11'], [1, 0xff, '18ff'], [1, 0x100, '190100'], [0x123, 0x4567, '9901234567']
	];
	test.each(headers)('the header of key %p, number %p', (kid, counter, header) => {
		expect(shown(writeHeader(kid, counter))).toBe(header);
		expect(readHeader(hex(header))).toEqual({ kid, counter, length: header.length / 2 });
	});

	test('a header that ends too soon, or counts further than numbers go here', () => {
		for (const broken of ['', '08', '0901', '99012345', '0fffffffffffffffff', 'f0ffffffffffffffff']) expect(readHeader(hex(broken))).toBeNull();
	});

	const words = hex('4945544620534672616d65205747'), piece = hex('64726166742d696574662d736672616d652d656e63');
	const sealed = '990123456794f509d36e9beacb0e261d99c7d1e972f1fed787d4049f17ca21353c1cc24d56ceabced279';
	test('a piece', async () => {
		const base = hex('000102030405060708090a0b0c0d0e0f');
		expect(shown((await frameKey(base, 0x123, 'encrypt')).salt)).toBe('84991c167b8cd23c93708ec7');
		expect(shown(await sealFrame(await frameKey(base, 0x123, 'encrypt'), 0x4567, words, piece))).toBe(sealed);
		const key = await frameKey(base, 0x123, 'decrypt'), frame = hex(sealed);
		expect(shown(await openFrame(key, readHeader(frame)!, words, frame))).toBe(shown(piece));
	});

	test('nothing of it can be changed: not the piece, not the number, not the words in the open', async () => {
		const key = await frameKey(hex('000102030405060708090a0b0c0d0e0f'), 0x123, 'decrypt'), frame = hex(sealed);
		for (let at = 0; at < frame.length; at++) {
			const other = frame.slice();
			other[at] ^= 1;
			const header = readHeader(other);
			expect(header && await openFrame(key, header, words, other)).toBeNull();
		}
		expect(await openFrame(key, readHeader(frame)!, joined(words, Uint8Array.of(0)), frame)).toBeNull();
	});

	// The standard gives the formula for it (5.1) and no numbers, so here they are from node.
	test('the next key of a sender', async () => {
		const first = hex('000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f'), second = await nextBaseKey(first);
		for (const [base, next] of [[first, second], [second, await nextBaseKey(second)]]) {
			expect(shown(next)).toBe(shown(new Uint8Array(hkdfSync('sha512', base, '', 'SFrame 1.0 Ratchet', 64))));
		}
	});
});

describe('RFC 9180', () => {
	const info = hex('4f6465206f6e2061204772656369616e2055726e'), aad = hex('436f756e742d30');
	const to = hex('04abc7e49a4c6b3566d77d0304addc6ed0e98512ffccf505e6a8e3eb25c685136f853148544876de76c0f2ef99cdc3a05ccf5ded7860c7c021238f9e2073d2356c');
	const enc = hex('04c06b4f6bebc7bb495cb797ab753f911aff80aefb86fd8b6fcc35525f3ab5f03e0b21bd31a86c6048af3cb2d98e0d3bf01da5cc4c39ff5370d331a4f1f7d5a4e0');
	const secret = hex('4265617574792069732074727574682c20747275746820626561757479');
	const ct = '58c61a45059d0c5704560e9d88b564a8b63f1364b8d1fcb3c4c6ddc1d291742465e902cd216f8908da49f8f96f';

	const url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
	async function pair(publicHalf: Bytes, privateHalf: string): Promise<CryptoKeyPair> {
		const jwk = { kty: 'EC', crv: 'P-256', x: url(publicHalf.subarray(1, 33)), y: url(publicHalf.subarray(33)), ext: true };
		const curve = { name: 'ECDH', namedCurve: 'P-256' };
		return {
			publicKey: await crypto.subtle.importKey('jwk', jwk, curve, true, []),
			privateKey: await crypto.subtle.importKey('jwk', { ...jwk, d: url(hex(privateHalf)) }, curve, false, ['deriveBits'])
		};
	}

	test('handing over', async () => {
		const once = await pair(enc, '90345e3a1d116c1dd39ae76d95ab858c142223a63e44f8f85318cfa91a84858e');
		const sent = await sealFor(to, info, secret, aad, once);
		expect(shown(sent.enc)).toBe(shown(enc));
		expect(shown(sent.ct)).toBe(ct);
	});

	test('taking', async () => {
		const mine = await pair(to, '317f915db7bc629c48fe765587897e01e282d3e8445f79f27f65d031a88082b2');
		expect(shown(await openFor(mine, info, enc, hex(ct), aad))).toBe(shown(secret));
		expect(await openFor(mine, joined(info, Uint8Array.of(0)), enc, hex(ct), aad)).toBeNull();
		expect(await openFor(mine, info, to, hex(ct), aad)).toBeNull();
		expect(await openFor(mine, info, hex('04' + '11'.repeat(64)), hex(ct), aad)).toBeNull(); // no point of the curve
	});

	test('a handing over of ours opens for that device alone', async () => {
		const { newKeyPair, publicBytes } = await import('./hpke');
		const [one, two] = [await newKeyPair(), await newKeyPair()], key = crypto.getRandomValues(new Uint8Array(32));
		const first = await sealFor(await publicBytes(one.publicKey), info, key), second = await sealFor(await publicBytes(one.publicKey), info, key);
		expect(shown(await openFor(one, info, first.enc, first.ct))).toBe(shown(key));
		expect(await openFor(two, info, first.enc, first.ct)).toBeNull();
		expect(shown(first.ct)).not.toBe(shown(second.ct));
	});
});
