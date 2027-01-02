/**
 * The direct-link helpers in e2ee.ts sign and check setup codes with the device keys the app
 * already has. They must never create an identity, never trust a device that was not pinned,
 * and never produce a signature that another signed format here would accept.
 */
import { beforeEach, expect, mock, test } from 'bun:test';

const SERVER = 'https://wabi.test';
const ME = 3;
const PEER = 2;
const REALM = `${SERVER}|${ME}`;

function jwt(sub: number): string {
	const enc = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
	return `${enc({ alg: 'none' })}.${enc({ sub })}.sig`;
}

let store = new Map<string, string>();
(globalThis as any).localStorage = {
	getItem: (key: string) => (store.has(key) ? store.get(key)! : null),
	setItem: (key: string, value: string) => { store.set(key, value); },
	removeItem: (key: string) => { store.delete(key); }
};
(globalThis as any).fetch = async () => new Response('{}', { status: 200 });

mock.module('$app/environment', () => ({ browser: true }));
mock.module('$lib/authSession', () => ({ keyOfAccount: () => null, onAuthSessionCleared: () => () => {}, getAuthToken: () => jwt(ME) }));
mock.module('$lib/api/authRefresh', () => ({ tryRefresh: async () => false }));
mock.module('$lib/serverUrl', () => ({ getServerUrl: () => SERVER }));

const e2ee = await import('../e2ee');

const subtle = globalThis.crypto.subtle;
const encoder = new TextEncoder();
const b64 = (bytes: ArrayBuffer) => Buffer.from(new Uint8Array(bytes)).toString('base64');
const peerSigning = await subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
const peerEncryption = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
const peerKeys = {
	encryptionPublicKey: b64(await subtle.exportKey('raw', peerEncryption.publicKey)),
	signingPublicKey: b64(await subtle.exportKey('raw', peerSigning.publicKey))
};
const peerSign = async (text: string) => b64(await subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, peerSigning.privateKey, encoder.encode(text)));
const pinKey = (userId: number, deviceId: string) => `wabi:e2ee-pin:v1:${REALM}:${userId}:${deviceId}`;
const PAYLOAD = '{"v":1,"k":"offer"}';

beforeEach(() => {
	store = new Map();
});

test('without an identity on this device nothing is created and nothing can be signed', async () => {
	expect(await e2ee.directLinkLocalDevice()).toBeNull();
	await expect(e2ee.signDirectLinkPayload(PAYLOAD)).rejects.toThrow('no encryption identity');
	expect([...store.keys()].some((key) => key.startsWith('wabi:e2ee-device:'))).toBe(false);
});

test('a code from a device this app never pinned is "unknown-device", never accepted', async () => {
	expect(await e2ee.verifyDirectLinkPayload(PEER, 'd_peer', PAYLOAD, await peerSign(`wabi-direct-link-v1|${PAYLOAD}`))).toBe('unknown-device');
	expect(await e2ee.pinnedDeviceFingerprint(PEER, 'd_peer')).toBeNull();
});

test('a pinned device\'s direct-link signature verifies; the same key over other formats does not', async () => {
	store.set(pinKey(PEER, 'd_peer'), JSON.stringify(peerKeys));
	expect(await e2ee.verifyDirectLinkPayload(PEER, 'd_peer', PAYLOAD, await peerSign(`wabi-direct-link-v1|${PAYLOAD}`))).toBe('ok');
	for (const other of [PAYLOAD, `wabi-e2ee-v1|${PAYLOAD}`, `wabi-room-key-v1|${PAYLOAD}`]) {
		expect(await e2ee.verifyDirectLinkPayload(PEER, 'd_peer', PAYLOAD, await peerSign(other))).toBe('bad-signature');
	}
	expect(await e2ee.verifyDirectLinkPayload(PEER, 'd_peer', PAYLOAD, 'not base64 at all!')).toBe('bad-signature');
	expect(await e2ee.verifyDirectLinkPayload(PEER, 'd_other', PAYLOAD, await peerSign(`wabi-direct-link-v1|${PAYLOAD}`))).toBe('unknown-device');
	expect(await e2ee.pinnedDeviceFingerprint(PEER, 'd_peer')).toBe(await e2ee.fingerprintDevice(peerKeys));
});

test('this device signs with its existing key, under the direct-link prefix only', async () => {
	const identity = await e2ee.ensureE2eeDeviceRegistered();
	const local = await e2ee.directLinkLocalDevice();
	expect(local).toEqual({ userId: ME, deviceId: identity.deviceId, fingerprint: await e2ee.fingerprintDevice(identity) });

	const signature = await e2ee.signDirectLinkPayload(PAYLOAD);
	const publicKey = await subtle.importKey('raw', Buffer.from(identity.signingPublicKey, 'base64'), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
	const checks = (text: string) => subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, publicKey, Buffer.from(signature, 'base64'), encoder.encode(text));
	expect(await checks(`wabi-direct-link-v1|${PAYLOAD}`)).toBe(true);
	expect(await checks(PAYLOAD)).toBe(false);
	expect(await checks(`wabi-e2ee-v1|${PAYLOAD}`)).toBe(false);
});
