// @ts-nocheck — TS 6.0 typed-array generics vs Web Crypto BufferSource types; verified runtime-safe.
import { get } from 'svelte/store';
import { browser } from '$app/environment';
import { getAuthToken } from '$lib/authSession';
import { tryRefresh } from '$lib/api/authRefresh';
import { canKeepKeys } from '$lib/canKeepKeys';
import { getServerUrl } from '$lib/serverUrl';
import { connected, socket } from '$lib/socketConnectionState';
import { serverKnowsRepeats } from '$lib/messageDelivery';
import type { Message } from '$lib/socket-types';
import { E2eeNoKeyError, classifyUnreadable, unreadableMessageText, type E2eeUnreadableClass } from './e2eeUnreadable';
import { E2eeElsewhereError, E2eeUnansweredError } from './e2eeSendFailure';
import type { AttachmentEncryptionMeta } from '../../../packages/wabi-protocol/src';

import { E2EE_MESSAGE_PREFIX, forgetE2eeRead, markE2eeObserved, rememberE2eeRead, sealedFields } from './e2eeEnvelope';
import { sayPlaceOnce } from './e2eePlaces';
import { describeDevice } from './e2eeDevices';
import { autoUpdateKeysChosen } from './dm/dmSendPreferences';
export { E2EE_MESSAGE_PREFIX };
const DEVICE_VERSION = 1;
const FILE_CHUNK_SIZE = 1024 * 1024;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

type WrappedLocalBytes = { iv: string; ciphertext: string };

type StoredDeviceIdentity = {
	v: 1;
	deviceId: string;
	label: string;
	encryptionPublicKey: string;
	signingPublicKey: string;
	encryptionPrivateKey: WrappedLocalBytes;
	signingPrivateKey: WrappedLocalBytes;
	createdAt: string;
};

export type E2eeDeviceBundle = {
	userId: number;
	deviceId: string;
	label?: string | null;
	encryptionPublicKey: string;
	signingPublicKey: string;
	createdAt: string;
	lastSeenAt: string;
	revokedAt?: string | null;
};

export type WrappedRoomKey = {
	recipientUserId: number;
	recipientDeviceId: string;
	ephemeralPublicKey: string;
	salt: string;
	iv: string;
	ciphertext: string;
	senderDeviceId: string;
	signature: string;
};

export type E2eeRoomStatus = {
	enabled: boolean;
	/** New private rooms start here until encryption or an explicit readable choice. */
	pendingDefault?: boolean;
	serverReadableSelected?: boolean;
	serverReadableAllowedByMe?: boolean;
	/**
	 * Albums here are stored server-readable. In a conversation with encryption on or pending they
	 * open only while every current member has agreed (`albumsAgreed`); each member agrees or
	 * withdraws for themselves.
	 */
	albumsAgreed?: boolean;
	albumsAgreedByMe?: boolean;
	albumsAgreedUserIds?: number[];
	memberUserIds?: number[];
	epoch: number;
	membershipRevision: string;
	currentMembershipRevision: string;
	needsRekey: boolean;
	/** The server takes any higher number for a new key. An older one only takes the next. */
	freeEpochs?: boolean;
	/**
	 * Said by this device and never written down: it knows that the conversation is encrypted, and the server does not
	 * any more. So it needs new keys. `asked`: somebody chose server-readable messages there, so a person starts it.
	 */
	startsAgain?: 'itself' | 'asked';
	devices: E2eeDeviceBundle[];
	/** Who the room waits for. Before encryption is on, AI accounts are named here too. */
	missingUserIds: number[];
	/** AI accounts in the conversation. They stay members and never get a key. */
	aiAccountUserIds?: number[];
	keyEnvelopes: WrappedRoomKey[];
	downgradeAllowed: false;
};

export type E2eeAttachmentMeta = AttachmentEncryptionMeta & {
	epoch: number;
	chunkSize: number;
	noncePrefix: string;
	fileId: string;
};

type LocalIdentity = {
	deviceId: string;
	label: string;
	encryptionPublicKey: string;
	signingPublicKey: string;
	encryptionPrivateKey: CryptoKey;
	signingPrivateKey: CryptoKey;
};

type E2eeMessageEnvelope = {
	v: 1;
	room: string;
	epoch: number;
	membershipRevision: string;
	senderDeviceId: string;
	iv: string;
	ciphertext: string;
	signature: string;
};

type E2eePayload = {
	v: 1;
	text: string;
	type: string;
	options: Record<string, unknown>;
};

export type E2eePreparedMessage = Message & {
	e2ee?: boolean;
	e2eeVerified?: boolean;
	e2eeEpoch?: number;
	e2eeSenderDeviceId?: string;
	e2eeError?: string;
	e2eeUnreadable?: E2eeUnreadableClass;
};

export class E2eeTrustError extends Error {
	devices: Array<{ userId: number; deviceId: string; fingerprint: string; label?: string | null }>;
	constructor(message: string, devices: E2eeTrustError['devices']) {
		super(message);
		this.name = 'E2eeTrustError';
		this.devices = devices;
	}
}

function requireCrypto(): SubtleCrypto {
	if (!browser || !canKeepKeys()) throw new E2eeNoKeyError('This client does not provide WebCrypto required for E2EE.');
	return globalThis.crypto.subtle;
}

function bytesToBase64(bytes: Uint8Array): string {
	let binary = '';
	const chunk = 0x8000;
	for (let i = 0; i < bytes.length; i += chunk) {
		binary += String.fromCharCode(...bytes.subarray(i, Math.min(i + chunk, bytes.length)));
	}
	return btoa(binary);
}

function base64ToBytes(value: string): Uint8Array {
	const binary = atob(value);
	const out = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
	return out;
}

function decodeJwtUserId(token: string): number {
	try {
		const raw = token.split('.')[1];
		if (!raw) return 0;
		const normalized = raw.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(raw.length / 4) * 4, '=');
		const payload = JSON.parse(atob(normalized));
		const value = Number(payload?.sub);
		return Number.isInteger(value) && value > 0 ? value : 0;
	} catch {
		return 0;
	}
}

function realm(): { server: string; token: string; userId: number; key: string } {
	const server = getServerUrl().replace(/\/+$/, '');
	const token = getAuthToken(server) || getAuthToken();
	if (!token) throw new Error('Sign in with a registered account to use E2EE.');
	const userId = decodeJwtUserId(token);
	if (!userId) throw new Error('E2EE requires a registered account.');
	return { server, token, userId, key: `${server}|${userId}` };
}

/** A status cache must never cross servers or signed-in accounts. */
export function e2eeClientRealmKey(): string { return realm().key; }

const isAt = (account: string): boolean => { try { return realm().key === account; } catch { return false; } };
/**
 * The window may have moved on to another account while something was on its way. So whoever waits for anything takes the
 * account before it waits, hands it on, and nothing is written, sent or given back once somebody else is signed in.
 */
function stillAt(account: string): void { if (!isAt(account)) throw new E2eeElsewhereError(); }

function safeLocalGet(key: string): string | null {
	try { return localStorage.getItem(key); } catch { return null; }
}
function safeLocalSet(key: string, value: string): void {
	try { localStorage.setItem(key, value); } catch { throw new Error('This client cannot persist E2EE key material locally.'); }
}
function safeLocalRemove(key: string): void {
	try { localStorage.removeItem(key); } catch { /* nothing can be kept here at all */ }
}
/** What the server would tell again, and this browser has no room for. It holds until the page is closed. */
const unwritten = new Map<string, string>();
const kept = (key: string): string | null => unwritten.get(key) ?? safeLocalGet(key);
function keep(key: string, value: string): void {
	try { safeLocalSet(key, value); unwritten.delete(key); }
	catch { unwritten.set(key, value); }
}

/**
 * A request that gets no answer has to end, because the button that sent it waits for it in every view.
 * Long enough for a weak line to come back after a hole.
 */
const REQUEST_TIMEOUT_MS = 30_000;

async function authorizedFetch(path: string, init: RequestInit = {}): Promise<Response> {
	const r = realm();
	const request = async (): Promise<Response> => {
		const token = getAuthToken(r.server) || getAuthToken();
		if (!token) throw new Error('Your session expired. Sign in again before using E2EE.');
		stillAt(r.key);
		return fetch(`${r.server}${path}`, {
			// Safari before 16 has no such clock. There a request waits for as long as it takes.
			signal: AbortSignal.timeout?.(REQUEST_TIMEOUT_MS),
			...init,
			credentials: 'include',
			headers: { Authorization: `Bearer ${token}`, ...(init.body ? { 'Content-Type': 'application/json' } : {}), ...(init.headers ?? {}) }
		});
	};
	let response = await request();
	if (response.status === 401 && await tryRefresh(r.server)) response = await request();
	return response;
}

async function responseJson(response: Response): Promise<any> {
	// A good answer cut off in the middle is no answer. Read as an empty one it would say "not encrypted".
	if (response.ok) return response.json();
	const value = await response.json().catch(() => ({}));
	throw Object.assign(new Error(value?.error || `E2EE request failed (${response.status}).`), { status: response.status });
}

function deviceStorageKey(account: string): string { return `wabi:e2ee-device:v${DEVICE_VERSION}:${account}`; }
function wrapSecretKey(account: string): string { return `wabi:e2ee-wrap-secret:v1:${account}`; }
function roomKeyStorageKey(account: string, channelId: string, epoch: number): string { return `wabi:e2ee-room-key:v1:${account}:${channelId}:${epoch}`; }
function roomStatusStorageKey(channelId: string): string { return `wabi:e2ee-room-status:v1:${realm().key}:${channelId}`; }
function pinStorageKey(account: string, userId: number, deviceId: string): string { return `wabi:e2ee-pin:v1:${account}:${userId}:${deviceId}`; }

function getOrCreateWrapSecret(account: string): Uint8Array {
	const key = wrapSecretKey(account);
	const existing = safeLocalGet(key);
	if (existing) return base64ToBytes(existing);
	const bytes = crypto.getRandomValues(new Uint8Array(32));
	stillAt(account);
	safeLocalSet(key, bytesToBase64(bytes));
	return bytes;
}

async function localWrapKey(account: string): Promise<CryptoKey> {
	return requireCrypto().importKey('raw', getOrCreateWrapSecret(account), { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

async function wrapLocalBytes(account: string, bytes: Uint8Array): Promise<WrappedLocalBytes> {
	const iv = crypto.getRandomValues(new Uint8Array(12));
	const ciphertext = await requireCrypto().encrypt({ name: 'AES-GCM', iv }, await localWrapKey(account), bytes);
	return { iv: bytesToBase64(iv), ciphertext: bytesToBase64(new Uint8Array(ciphertext)) };
}

async function unwrapLocalBytes(account: string, value: WrappedLocalBytes): Promise<Uint8Array> {
	const clear = await requireCrypto().decrypt(
		{ name: 'AES-GCM', iv: base64ToBytes(value.iv) }, await localWrapKey(account), base64ToBytes(value.ciphertext)
	);
	return new Uint8Array(clear);
}

function defaultDeviceLabel(): string {
	if (!browser) return 'Wabi device';
	return describeDevice(navigator.userAgent || '', navigator.platform || '', Boolean((globalThis as any).__TAURI_INTERNALS__));
}

async function createIdentity(account: string): Promise<StoredDeviceIdentity> {
	const subtle = requireCrypto();
	const encryption = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
	const signing = await subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
	const encryptionPublic = new Uint8Array(await subtle.exportKey('raw', encryption.publicKey));
	const signingPublic = new Uint8Array(await subtle.exportKey('raw', signing.publicKey));
	const encryptionPrivate = new Uint8Array(await subtle.exportKey('pkcs8', encryption.privateKey));
	const signingPrivate = new Uint8Array(await subtle.exportKey('pkcs8', signing.privateKey));
	return {
		v: 1,
		deviceId: `d_${crypto.randomUUID().replace(/-/g, '')}`,
		label: defaultDeviceLabel(),
		encryptionPublicKey: bytesToBase64(encryptionPublic),
		signingPublicKey: bytesToBase64(signingPublic),
		encryptionPrivateKey: await wrapLocalBytes(account, encryptionPrivate),
		signingPrivateKey: await wrapLocalBytes(account, signingPrivate),
		createdAt: new Date().toISOString(),
	};
}

async function loadLocalIdentity(account: string): Promise<LocalIdentity> {
	const key = deviceStorageKey(account);
	let stored: StoredDeviceIdentity | null = null;
	const raw = safeLocalGet(key);
	if (raw) {
		try { stored = JSON.parse(raw); } catch { stored = null; }
	}
	if (!stored || stored.v !== 1 || !stored.deviceId) {
		stored = await createIdentity(account);
		stillAt(account);
		safeLocalSet(key, JSON.stringify(stored));
	}
	const subtle = requireCrypto();
	const encryptionPrivateKey = await subtle.importKey(
		'pkcs8', await unwrapLocalBytes(account, stored.encryptionPrivateKey), { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']
	);
	const signingPrivateKey = await subtle.importKey(
		'pkcs8', await unwrapLocalBytes(account, stored.signingPrivateKey), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']
	);
	return {
		deviceId: stored.deviceId,
		label: stored.label,
		encryptionPublicKey: stored.encryptionPublicKey,
		signingPublicKey: stored.signingPublicKey,
		encryptionPrivateKey,
		signingPrivateKey,
	};
}

const deviceRegistrationInFlight = new Map<string, Promise<LocalIdentity>>();
const deviceRegistrationSuccess = new Map<string, { identity: LocalIdentity; until: number }>();
const DEVICE_REGISTRATION_TTL_MS = 30_000;

async function postDevice(identity: LocalIdentity): Promise<Response> {
	return authorizedFetch('/api/e2ee/devices', {
		method: 'POST',
		body: JSON.stringify({
			deviceId: identity.deviceId,
			label: identity.label,
			encryptionPublicKey: identity.encryptionPublicKey,
			signingPublicKey: identity.signingPublicKey,
		})
	});
}

async function registerCurrentDevice(account: string): Promise<LocalIdentity> {
	let identity = await loadLocalIdentity(account);
	stillAt(account);
	let response = await postDevice(identity);
	stillAt(account);
	if (response.status === 409) {
		// The server will not take this identity back: it was removed from the account (from the
		// device list, on this or another device), or its id is held with other keys. It never
		// restores one silently, so this device starts over with a new identity under a new id.
		// Room keys already cached here stay; new ones arrive at the next key update.
		const previous = JSON.parse(safeLocalGet(deviceStorageKey(account)) || 'null') as StoredDeviceIdentity | null;
		const fresh = await createIdentity(account);
		stillAt(account);
		if (previous?.label) fresh.label = previous.label;
		safeLocalSet(deviceStorageKey(account), JSON.stringify(fresh));
		identity = await loadLocalIdentity(account);
		stillAt(account);
		response = await postDevice(identity);
	}
	const device = (await responseJson(response))?.device;
	stillAt(account);
	// New here: whoever takes one of the last places hears it. An older device was seen later than it was added.
	if (device?.createdAt && device.createdAt === device.lastSeenAt) {
		// Not fetched when it is needed: it would bring the app's own file along while somebody signs in, and a start that loses that one never opens.
		void sayPlaceOnce(identity.deviceId, account, { realm: e2eeClientRealmKey, devices: listMyE2eeDevices }).catch(() => {});
	}
	return identity;
}

export async function ensureE2eeDeviceRegistered(key = e2eeClientRealmKey()): Promise<LocalIdentity> {
	stillAt(key);
	const recent = deviceRegistrationSuccess.get(key);
	if (recent && recent.until > Date.now()) return recent.identity;
	const existing = deviceRegistrationInFlight.get(key);
	if (existing) return existing;
	const pending = registerCurrentDevice(key);
	deviceRegistrationInFlight.set(key, pending);
	try {
		const identity = await pending;
		deviceRegistrationSuccess.set(key, { identity, until: Date.now() + DEVICE_REGISTRATION_TTL_MS });
		return identity;
	}
	finally { if (deviceRegistrationInFlight.get(key) === pending) deviceRegistrationInFlight.delete(key); }
}

const lists = (status: E2eeRoomStatus, mine: Pick<StoredDeviceIdentity, 'deviceId' | 'encryptionPublicKey' | 'signingPublicKey'>): boolean =>
	status.devices.some((device) => device.deviceId === mine.deviceId && !device.revokedAt &&
		device.encryptionPublicKey === mine.encryptionPublicKey && device.signingPublicKey === mine.signingPublicKey);

/**
 * The identity this device seals and opens with in a conversation. Where the list of its devices has this one, the
 * server has nothing to add: that saves a request for every message, and it works without a line. The server looks
 * at the device again when the message arrives.
 */
async function identityIn(status: E2eeRoomStatus, account: string): Promise<LocalIdentity> {
	if (storedDeviceExists(account)) {
		const mine = await loadLocalIdentity(account);
		stillAt(account);
		if (lists(status, mine)) return mine;
	}
	return ensureE2eeDeviceRegistered(account);
}

export async function allowServerReadableRoom(channelId: string): Promise<void> {
	await responseJson(await authorizedFetch(`/api/e2ee/channels/${encodeURIComponent(channelId)}/allow-server-readable`, { method: 'POST' }));
}

/** This member's own agreement (or withdrawal) to server-readable albums in a conversation. */
export async function setAlbumsAgreement(channelId: string, agree: boolean): Promise<void> {
	await responseJson(await authorizedFetch(`/api/e2ee/channels/${encodeURIComponent(channelId)}/albums-agreement`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ agree })
	}));
}

export type MyE2eeDevice = E2eeDeviceBundle & { fingerprint: string; current: boolean };

/** The key this browser or app holds for an account, as it is written down, without creating one. */
function storedDevice(account: string): StoredDeviceIdentity | null {
	try { return JSON.parse(safeLocalGet(deviceStorageKey(account)) || 'null'); } catch { return null; }
}
const storedDeviceId = (account: string): string => String(storedDevice(account)?.deviceId || '');

/**
 * Every device key registered to this account on this server, newest activity first, with the
 * one held here marked. Each browser profile, installed app and cleared-storage restart makes
 * its own key, so an account collects them; this is where they can be told apart and removed.
 */
export async function listMyE2eeDevices(): Promise<MyE2eeDevice[]> {
	const mine = storedDeviceId(e2eeClientRealmKey());
	const body = await responseJson(await authorizedFetch('/api/e2ee/devices'));
	const devices = (Array.isArray(body?.devices) ? body.devices : []) as E2eeDeviceBundle[];
	const listed = await Promise.all(devices.filter((device) => !device.revokedAt).map(async (device) => ({
		// On plain http there are no tools to work it out; the list is still worth seeing.
		...device, fingerprint: canKeepKeys() ? await fingerprintDevice(device) : '', current: device.deviceId === mine,
	})));
	return listed.sort((a, b) => Number(b.current) - Number(a.current) || String(b.lastSeenAt).localeCompare(String(a.lastSeenAt)));
}

/**
 * Remove one of this account's device keys. The server stops handing it new room keys;
 * conversations it was in ask for a key update before the next send. It cannot be undone:
 * that device makes a new key the next time it opens Wabi.
 */
export async function removeMyE2eeDevice(deviceId: string): Promise<void> {
	const account = e2eeClientRealmKey();
	await responseJson(await authorizedFetch(`/api/e2ee/devices/${encodeURIComponent(deviceId)}`, { method: 'DELETE' }));
	if (deviceId === storedDeviceId(account)) deviceRegistrationSuccess.delete(account);
}

/** Name the key held here, so it can be recognised in the list from another device. */
export async function renameThisE2eeDevice(label: string): Promise<void> {
	const clean = label.trim().slice(0, 80);
	if (!clean) throw new Error('Give this device a name.');
	const account = e2eeClientRealmKey();
	const key = deviceStorageKey(account);
	const stored = JSON.parse(safeLocalGet(key) || 'null') as StoredDeviceIdentity | null;
	if (!stored?.deviceId) throw new Error('This device has no encryption key yet.');
	safeLocalSet(key, JSON.stringify({ ...stored, label: clean }));
	deviceRegistrationSuccess.delete(account);
	await registerCurrentDevice(account);
}

export async function fingerprintDevice(device: Pick<E2eeDeviceBundle, 'encryptionPublicKey' | 'signingPublicKey'>): Promise<string> {
	const digest = new Uint8Array(await requireCrypto().digest('SHA-256', encoder.encode(`${device.encryptionPublicKey}|${device.signingPublicKey}`)));
	return [...digest.slice(0, 16)].map((b) => b.toString(16).padStart(2, '0')).join('').match(/.{1,4}/g)?.join(' ') || '';
}

// ---------------------------------------------------------------------------
// Direct link (docs/plans/2026-12-01-direct-dm-when-server-down.md)
//
// Two devices that already pinned each other here set up a direct, unsaved chat while the
// server is unreachable. These helpers only sign and check that chat's setup codes; they
// never fetch, pin, create or replace keys.
// ---------------------------------------------------------------------------

/**
 * Every direct-link signature covers this prefix and then the exact payload string. The
 * other formats signed in this file start `wabi-e2ee-v1|` and `wabi-room-key-v1|`, so a
 * direct-link signature can never pass as a message or room-key signature, or the reverse.
 * The device key is deliberately not offered as a sign-anything helper.
 */
const DIRECT_LINK_DOMAIN = 'wabi-direct-link-v1|';

export type DirectLinkVerdict = 'ok' | 'unknown-device' | 'bad-signature';

function storedDeviceExists(account: string): boolean {
	return Boolean(safeLocalGet(deviceStorageKey(account)));
}

function pinnedDeviceKeys(account: string, userId: number, deviceId: string): { encryptionPublicKey: string; signingPublicKey: string } | null {
	const raw = safeLocalGet(pinStorageKey(account, userId, deviceId));
	if (!raw) return null;
	try {
		const value = JSON.parse(raw);
		return typeof value?.encryptionPublicKey === 'string' && typeof value?.signingPublicKey === 'string' ? value : null;
	} catch {
		return null;
	}
}

/**
 * This account and this device's existing encryption identity, or null when the device never
 * made one. It never creates an identity: a device that has not taken part in encrypted DMs
 * has nothing the other side pinned, so it cannot vouch for a code.
 */
export async function directLinkLocalDevice(): Promise<{ userId: number; deviceId: string; fingerprint: string } | null> {
	const { key: account, userId } = realm();
	if (!storedDeviceExists(account)) return null;
	const identity = await loadLocalIdentity(account);
	return { userId, deviceId: identity.deviceId, fingerprint: await fingerprintDevice(identity) };
}

/** Sign one direct-link payload string with this device's existing signing key. */
export async function signDirectLinkPayload(payload: string): Promise<string> {
	const account = e2eeClientRealmKey();
	if (!storedDeviceExists(account)) throw new Error('This device has no encryption identity.');
	const identity = await loadLocalIdentity(account);
	return sign(identity.signingPrivateKey, DIRECT_LINK_DOMAIN + payload);
}

/** Check a direct-link signature against the key this device pinned for that person's device. */
export async function verifyDirectLinkPayload(userId: number, deviceId: string, payload: string, signature: string): Promise<DirectLinkVerdict> {
	const device = pinnedDeviceKeys(e2eeClientRealmKey(), userId, deviceId);
	if (!device) return 'unknown-device';
	try {
		return await verify(device.signingPublicKey, DIRECT_LINK_DOMAIN + payload, signature) ? 'ok' : 'bad-signature';
	} catch {
		return 'bad-signature';
	}
}

/** The fingerprint of a device this device pinned, for people to compare; null if never pinned. */
export async function pinnedDeviceFingerprint(userId: number, deviceId: string): Promise<string | null> {
	const device = pinnedDeviceKeys(e2eeClientRealmKey(), userId, deviceId);
	return device ? fingerprintDevice(device) : null;
}

async function pinDevice(account: string, device: E2eeDeviceBundle, allowNew: boolean): Promise<void> {
	const key = pinStorageKey(account, device.userId, device.deviceId);
	const raw = safeLocalGet(key);
	if (raw) {
		const stored = JSON.parse(raw) as { encryptionPublicKey: string; signingPublicKey: string };
		if (stored.encryptionPublicKey !== device.encryptionPublicKey || stored.signingPublicKey !== device.signingPublicKey) {
			throw new E2eeTrustError('A previously known E2EE device changed identity keys. Wabi refused the change.', [{
				userId: device.userId, deviceId: device.deviceId, label: device.label, fingerprint: await fingerprintDevice(device),
			}]);
		}
		return;
	}
	if (!allowNew) {
		throw new E2eeTrustError('A new participant device needs verification before Wabi can rotate this room key.', [{
			userId: device.userId, deviceId: device.deviceId, label: device.label, fingerprint: await fingerprintDevice(device),
		}]);
	}
	stillAt(account);
	safeLocalSet(key, JSON.stringify({ encryptionPublicKey: device.encryptionPublicKey, signingPublicKey: device.signingPublicKey }));
}

async function pinDevices(account: string, devices: E2eeDeviceBundle[], allowNew: boolean): Promise<void> {
	const unknown: E2eeTrustError['devices'] = [];
	for (const device of devices) {
		try { await pinDevice(account, device, allowNew); }
		catch (error) {
			if (error instanceof E2eeTrustError) unknown.push(...error.devices);
			else throw error;
		}
	}
	if (unknown.length) throw new E2eeTrustError('New or changed E2EE devices require verification before rekeying.', unknown);
}

/**
 * The server lost what it knew about an encrypted conversation, or was put back to a day before that. Here it stays
 * encrypted, whatever the answer says beside that. It needs new keys, as after any change of its members or devices.
 */
const keysStartAgain = (prior: E2eeRoomStatus, status: E2eeRoomStatus): E2eeRoomStatus => ({
	...status, enabled: true, pendingDefault: false, serverReadableSelected: false, serverReadableAllowedByMe: false,
	epoch: prior.epoch, keyEnvelopes: [], needsRekey: true, startsAgain: status.serverReadableSelected ? 'asked' : 'itself',
	// An AI account never had a key there, so nobody waits for its device.
	missingUserIds: status.missingUserIds.filter((id) => !status.aiAccountUserIds?.includes(id)),
});

/** Where the newest answer said so. What stays written down is the conversation as it was. */
const startingAgain = new Map<string, E2eeRoomStatus>();

/** Writes the answer down and returns the status that counts on this device. */
function cacheRoomStatus(channelId: string, status: E2eeRoomStatus): E2eeRoomStatus {
	const key = roomStatusStorageKey(channelId);
	const prior = cachedRoomStatus(channelId);
	// E2EE has no downgrade endpoint. Never let a stale/lying disabled
	// response erase a locally observed encrypted-room boundary.
	if (prior?.enabled && !status.enabled) {
		// An older server takes only the first number there, which an old key has already.
		if (!status.freeEpochs) return prior;
		const again = keysStartAgain(prior, status);
		startingAgain.set(key, again);
		return again;
	}
	startingAgain.delete(key);
	keep(key, JSON.stringify(status));
	if (status.enabled && !prior?.enabled && unwritten.has(key)) {
		// Nothing may say "not encrypted" here after the next start. The bare fact fits where that stood.
		safeLocalRemove(key);
		// With this device's own line in it, if that fits too: then it can go on sealing without a connection.
		const mine = storedDeviceId(e2eeClientRealmKey());
		for (const devices of [status.devices.filter(({ deviceId }) => deviceId === mine), []]) {
			try { safeLocalSet(key, JSON.stringify({ ...status, devices, keyEnvelopes: [] })); break; } catch { /* then the server is asked */ }
		}
	}
	return status;
}

function cachedRoomStatus(channelId: string): E2eeRoomStatus | null {
	const key = roomStatusStorageKey(channelId);
	const [here, written] = [unwritten.get(key), safeLocalGet(key)].map((raw) => {
		try {
			const status = JSON.parse(raw ?? 'null') as E2eeRoomStatus | null;
			// An older Wabi also wrote down answers that had stopped halfway.
			return typeof status?.enabled === 'boolean' ? status : null;
		} catch { return null; }
	});
	// Another tab may have written down that the conversation is encrypted since.
	return written?.enabled && !here?.enabled ? written : here ?? written;
}

/** This device no longer goes by "not encrypted" there: only the server can say it from now on, asked anew. */
export function forgetReadable(channelId: string): void {
	const key = roomStatusStorageKey(channelId);
	said.delete(key);
	if (cachedRoomStatus(channelId)?.enabled) return;
	forgotten.set(key, (forgotten.get(key) ?? 0) + 1);
	unwritten.delete(key);
	safeLocalRemove(key);
}

/** This device's last stored status for a room (no network), or null. Never a downgrade of an observed encrypted room. */
export function storedE2eeRoomStatus(channelId: string): E2eeRoomStatus | null {
	try { return cachedRoomStatus(channelId); } catch { return null; }
}

/** Nothing speaks against open words there: it is not encrypted or about to be, and where somebody chose server-readable, this person agreed. */
const takesReadable = (status: E2eeRoomStatus): boolean =>
	!status.enabled && !status.pendingDefault && !(status.serverReadableSelected && !status.serverReadableAllowedByMe);
/** The connection that stands, once this account is signed in over it. From then on the server also says over it when a conversation gets encrypted. */
const line = (): object | null => {
	const sock = get(connected) ? get(socket) : null;
	return sock && serverKnowsRepeats(sock) !== undefined ? sock : null;
};
/** What the server said last about a conversation, and over which connection that holds. */
const said = new Map<string, { over: object; readable: boolean }>();
/** Whether open words may leave for a conversation now. `unknown`: only the server can say, over the connection that stands. */
export function standing(channelId: string): 'sealed' | 'readable' | 'unknown' {
	try {
		const key = roomStatusStorageKey(channelId);
		if (cachedRoomStatus(channelId)?.enabled) return 'sealed';
		const word = turningOn.has(key) ? undefined : said.get(key);
		return !word || word.over !== line() ? 'unknown' : word.readable ? 'readable' : 'sealed';
	} catch { return 'unknown'; }
}
/** As far as this device knows, open words may go there. Whether they still may, only the server can say. */
export function knownReadable(channelId: string): boolean {
	const status = storedE2eeRoomStatus(channelId);
	return Boolean(status && takesReadable(status));
}
/** Hears it whenever the server has said how a conversation stands. Set by openWords.ts. */
let told: (channelId: string) => void = () => {};
export function whenTold(then: typeof told): void { told = then; }

/**
 * The server keeps only the newest key, sealed for each device, and a device opens one when a message needs it. So the last one that
 * came for this device is opened and kept before another one takes its place here. It asks the server for nothing and trusts nobody new.
 * To be called until it gives null, and then the next one is written at once: meanwhile another answer can have put one more there.
 * `tried` are those that would not open.
 */
function openedBefore(next: number, account: string, channelId: string, tried: Set<number>): Promise<unknown> | null {
	const known = cachedRoomStatus(channelId);
	const mine = storedDevice(account);
	if (!known?.enabled || known.epoch === next || tried.has(known.epoch) || hasRoomKey(channelId, known) ||
		!mine || !known.devices || !lists(known, mine) || !known.keyEnvelopes?.some(({ recipientDeviceId }) => recipientDeviceId === mine.deviceId)) return null;
	tried.add(known.epoch);
	return currentRoomKey(account, channelId, known.epoch, known, false).catch(() => {});
}

/** Questions are numbered as they go out. What an earlier one brings never replaces what a later one has brought. */
let questions = 0;
const newest = new Map<string, number>();

/**
 * One question to the server. A "not encrypted" is written down only when `counts` says that it still holds.
 * `allowCached`: without an answer this device goes by what it knows, or, with `sealed`, by nothing but a known "encrypted".
 */
async function askForRoomStatus(channelId: string, allowCached: boolean | 'sealed', counts = () => true): Promise<E2eeRoomStatus> {
	const account = e2eeClientRealmKey();
	const key = roomStatusStorageKey(channelId);
	const turn = ++questions;
	const over = line();
	const registered = deviceRegistrationSuccess.get(account);
	let code = 0;
	try {
		const response = await authorizedFetch(`/api/e2ee/channels/${encodeURIComponent(channelId)}`);
		code = response.status;
		const status = await responseJson(response) as E2eeRoomStatus;
		if (typeof status?.enabled !== 'boolean') throw new Error('The answer does not say whether this conversation is encrypted.');
		delete status.startsAgain;
		stillAt(account);
		// The server had taken this device before the question went out, and does not list it now: it registers again at the next step.
		if (registered && status.devices && !lists(status, registered.identity) && deviceRegistrationSuccess.get(account) === registered) deviceRegistrationSuccess.delete(account);
		const tried = new Set<number>();
		for (let old; (old = openedBefore(status.epoch, account, channelId, tried)); stillAt(account)) await old;
		if (!status.enabled && !counts()) return status;
		const known = cachedRoomStatus(channelId);
		if (known && turn < (newest.get(key) ?? 0) && (known.enabled || !status.enabled)) return startingAgain.get(key) ?? known;
		newest.set(key, turn);
		const now = cacheRoomStatus(channelId, status);
		if (over && over === line()) {
			said.set(key, { over, readable: takesReadable(now) });
			queueMicrotask(() => told(channelId));
		}
		return now;
	} catch (error) {
		stillAt(account);
		const cached = allowCached ? cachedRoomStatus(channelId) : null;
		// From 502 on somebody else speaks, for a Wabi that is just starting again or cannot be reached.
		const answered = code > 0 && code < 502;
		// Without a line this device goes by what it knows. An answer that is of no use can hide that
		// the conversation is encrypted by now, so an older "not encrypted" does not count beside it.
		if (answered && turn > (newest.get(key) ?? 0)) said.delete(key);
		if (cached && (cached.enabled || (allowCached !== 'sealed' && !answered))) return cached;
		throw new E2eeUnansweredError(error, code);
	}
}

/**
 * How things stand now. A "not encrypted" counts only when nothing has happened since the question went out: when
 * encryption is being turned on here, or was turned on meanwhile, that comes first and the server is asked anew.
 * The same when there is another connection by now and something is to leave over it (`sealed`).
 * The attempt that turns it on asks `itself` and does not wait for its own end.
 */
async function askHowItIs(channelId: string, allowCached: boolean | 'sealed', itself = false): Promise<E2eeRoomStatus> {
	const account = e2eeClientRealmKey();
	const key = roomStatusStorageKey(channelId);
	for (;;) {
		const before = forgotten.get(key);
		const over = line();
		const counts = () => (itself || !turningOn.has(key)) && forgotten.get(key) === before &&
			(allowCached !== 'sealed' || line() === over || line() === null);
		const status = await askForRoomStatus(channelId, allowCached, counts);
		if (status.enabled || (counts() && !cachedRoomStatus(channelId)?.enabled)) return status;
		if (!itself) await turnedOn(key);
		stillAt(account);
	}
}

/** The newest question about each conversation that has no answer yet, and the connection it went out beside. */
const asked = new Map<string, { over: object | null; question: Promise<E2eeRoomStatus> }>();

export async function getE2eeRoomStatus(channelId: string, allowCached: boolean | 'sealed' = true): Promise<E2eeRoomStatus> {
	const key = roomStatusStorageKey(channelId);
	const mine = { over: line(), question: askHowItIs(channelId, allowCached) };
	asked.set(key, mine);
	try { return await mine.question; }
	finally { if (asked.get(key) === mine) asked.delete(key); }
}

/** Find out how a conversation stands now (`standing`). One that is being asked about already is not asked about twice. */
export async function askStanding(channelId: string): Promise<void> {
	const already = asked.get(roomStatusStorageKey(channelId));
	await (already && already.over === line() ? already.question : getE2eeRoomStatus(channelId, 'sealed'));
}

/** Ask for the status, but go by what this device knows when no answer comes in time. `allowCached`: see askForRoomStatus. */
async function roomStatusWithin(channelId: string, patience: number, allowCached: true | 'sealed' = true): Promise<E2eeRoomStatus> {
	const account = e2eeClientRealmKey();
	let timer: ReturnType<typeof setTimeout> | undefined;
	const late = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(new E2eeUnansweredError(new Error('Room status did not arrive in time.'))), patience);
	});
	try {
		return await Promise.race([getE2eeRoomStatus(channelId, allowCached), late]);
	} catch (error) {
		stillAt(account);
		const cached = cachedRoomStatus(channelId);
		if (cached && (cached.enabled || allowCached === true)) return cached;
		throw error;
	} finally {
		clearTimeout(timer);
	}
}

/**
 * One room-status request for reading messages (shared per conversation by hydrationRoomStatus): a row is
 * never left waiting on the network forever.
 */
const READ_STATUS_TIMEOUT_MS = 12_000;
const roomStatusForReading = async (channelId: string) => forReading(channelId, await roomStatusWithin(channelId, READ_STATUS_TIMEOUT_MS));
/** What was sealed before the server lost the conversation opens with what this device knew then: its devices, and the key that was sealed for this one. */
const forReading = (channelId: string, status: E2eeRoomStatus): E2eeRoomStatus => (status.startsAgain && cachedRoomStatus(channelId)) || status;

/**
 * Sealing asks first, because that saves a refusal. A conversation that this device knows to be encrypted is
 * not held up for long by it, and without a connection not at all, because the question would only hang too:
 * nothing goes out readable there, and the server checks the key, the members and their devices again when
 * the message arrives. Where it is not known to be encrypted, only the answer counts, also without a connection: that
 * can be back before the words leave, and somebody can have turned encryption on meanwhile. Words that `canWait` hold
 * nobody up either: without an answer, or without a connection, they stay here until the server has said how it stands
 * there (openWords.ts).
 */
export const sealing = { patience: 4_000 };
async function roomStatusForSealing(channelId: string, canWait: boolean): Promise<E2eeRoomStatus> {
	const known = cachedRoomStatus(channelId);
	const readable = canWait && knownReadable(channelId);
	if (!get(connected)) {
		if (known?.enabled) return known;
		if (readable) throw new E2eeUnansweredError(new Error('There is no connection.'));
	}
	return known?.enabled || readable ? roomStatusWithin(channelId, sealing.patience, 'sealed') : getE2eeRoomStatus(channelId, 'sealed');
}

function roomKeyCanonical(channelId: string, epoch: number, revision: string, envelope: Omit<WrappedRoomKey, 'signature'>): string {
	return [
		'wabi-room-key-v1', channelId, String(epoch), revision,
		String(envelope.recipientUserId), envelope.recipientDeviceId, envelope.ephemeralPublicKey,
		envelope.salt, envelope.iv, envelope.ciphertext, envelope.senderDeviceId,
	].join('|');
}

function messageAad(channelId: string, epoch: number, revision: string, senderDeviceId: string): Uint8Array {
	return encoder.encode(['wabi-e2ee-payload-v1', channelId, String(epoch), revision, senderDeviceId].join('|'));
}

function messageCanonical(envelope: Omit<E2eeMessageEnvelope, 'signature'>): string {
	return [
		'wabi-e2ee-v1', envelope.room, String(envelope.epoch), envelope.membershipRevision,
		envelope.senderDeviceId, envelope.iv, envelope.ciphertext,
	].join('|');
}

async function sign(privateKey: CryptoKey, value: string): Promise<string> {
	const signature = await requireCrypto().sign({ name: 'ECDSA', hash: 'SHA-256' }, privateKey, encoder.encode(value));
	return bytesToBase64(new Uint8Array(signature));
}

async function verify(publicKeyBase64: string, value: string, signature: string): Promise<boolean> {
	const key = await requireCrypto().importKey(
		'raw', base64ToBytes(publicKeyBase64), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']
	);
	return requireCrypto().verify({ name: 'ECDSA', hash: 'SHA-256' }, key, base64ToBytes(signature), encoder.encode(value));
}

async function deriveWrappingKey(privateKey: CryptoKey, publicKeyBase64: string, salt: Uint8Array, info: string): Promise<CryptoKey> {
	const subtle = requireCrypto();
	const publicKey = await subtle.importKey('raw', base64ToBytes(publicKeyBase64), { name: 'ECDH', namedCurve: 'P-256' }, false, []);
	const bits = await subtle.deriveBits({ name: 'ECDH', public: publicKey }, privateKey, 256);
	const hkdf = await subtle.importKey('raw', bits, 'HKDF', false, ['deriveKey']);
	return subtle.deriveKey(
		{ name: 'HKDF', hash: 'SHA-256', salt, info: encoder.encode(info) },
		hkdf,
		{ name: 'AES-GCM', length: 256 },
		false,
		['encrypt', 'decrypt']
	);
}

async function wrapRoomKey(
	channelId: string, epoch: number, revision: string, roomKey: Uint8Array,
	recipient: E2eeDeviceBundle, identity: LocalIdentity,
): Promise<WrappedRoomKey> {
	const ephemeral = await requireCrypto().generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
	const ephemeralPublicKey = bytesToBase64(new Uint8Array(await requireCrypto().exportKey('raw', ephemeral.publicKey)));
	const salt = crypto.getRandomValues(new Uint8Array(16));
	const iv = crypto.getRandomValues(new Uint8Array(12));
	const wrappingKey = await deriveWrappingKey(
		ephemeral.privateKey, recipient.encryptionPublicKey, salt,
		`wabi-room-key-v1|${channelId}|${epoch}|${revision}|${recipient.deviceId}`
	);
	const ciphertext = await requireCrypto().encrypt({ name: 'AES-GCM', iv }, wrappingKey, roomKey);
	const unsigned = {
		recipientUserId: recipient.userId,
		recipientDeviceId: recipient.deviceId,
		ephemeralPublicKey,
		salt: bytesToBase64(salt),
		iv: bytesToBase64(iv),
		ciphertext: bytesToBase64(new Uint8Array(ciphertext)),
		senderDeviceId: identity.deviceId,
	};
	return { ...unsigned, signature: await sign(identity.signingPrivateKey, roomKeyCanonical(channelId, epoch, revision, unsigned)) };
}

async function cacheRoomKey(account: string, channelId: string, epoch: number, roomKey: Uint8Array): Promise<void> {
	// The server keeps a sealed copy for this device, so without room for it here it is fetched again next time.
	const sealed = JSON.stringify(await wrapLocalBytes(account, roomKey));
	stillAt(account);
	keep(roomKeyStorageKey(account, channelId, epoch), sealed);
}

async function cachedRoomKey(account: string, channelId: string, epoch: number): Promise<Uint8Array | null> {
	const raw = kept(roomKeyStorageKey(account, channelId, epoch));
	if (!raw) return null;
	try { return await unwrapLocalBytes(account, JSON.parse(raw)); } catch { return null; }
}

/** Whether this device holds the key a conversation is sealed with now, as far as it knows. Known without a line. */
export function hasRoomKey(channelId: string, status: E2eeRoomStatus): boolean {
	try { return kept(roomKeyStorageKey(e2eeClientRealmKey(), channelId, status.epoch)) !== null; } catch { return false; }
}

function normalizeMessageUserId(value: string | undefined): number {
	if (!value) return 0;
	const raw = value.startsWith('user-') ? value.slice(5) : value;
	const parsed = Number(raw);
	return Number.isInteger(parsed) && parsed > 0 ? parsed : 0;
}

/** `trusts`: the device that made the key counts as known from now on, like the sender of a message that is read. */
async function currentRoomKey(account: string, channelId: string, epoch: number, status?: E2eeRoomStatus, trusts = true): Promise<Uint8Array> {
	const cached = await cachedRoomKey(account, channelId, epoch);
	stillAt(account);
	if (cached) return cached;
	const room = status ?? forReading(channelId, await getE2eeRoomStatus(channelId));
	if (!room.enabled || room.epoch !== epoch) {
		throw new E2eeNoKeyError('This device does not have the historical E2EE key for that message epoch.');
	}
	const identity = await identityIn(room, account);
	const envelope = room.keyEnvelopes.find((entry) => entry.recipientDeviceId === identity.deviceId);
	if (!envelope) throw new E2eeNoKeyError('This device was not a recipient of the current E2EE room key. Rekey the room from a participant device.');
	const sender = room.devices.find((device) => device.deviceId === envelope.senderDeviceId);
	if (!sender) throw new Error('The E2EE room-key sender device is no longer available for verification.');
	if (trusts || pinnedDeviceKeys(account, sender.userId, sender.deviceId)) await pinDevice(account, sender, true);
	const unsigned = { ...envelope } as WrappedRoomKey;
	const signature = unsigned.signature;
	delete (unsigned as any).signature;
	if (!await verify(sender.signingPublicKey, roomKeyCanonical(channelId, epoch, room.membershipRevision, unsigned), signature)) {
		throw new Error('Room-key signature verification failed. Wabi refused the key.');
	}
	const wrappingKey = await deriveWrappingKey(
		identity.encryptionPrivateKey,
		envelope.ephemeralPublicKey,
		base64ToBytes(envelope.salt),
		`wabi-room-key-v1|${channelId}|${epoch}|${room.membershipRevision}|${identity.deviceId}`
	);
	const clear = await requireCrypto().decrypt(
		{ name: 'AES-GCM', iv: base64ToBytes(envelope.iv) }, wrappingKey, base64ToBytes(envelope.ciphertext)
	);
	const keyBytes = new Uint8Array(clear);
	if (keyBytes.length !== 32) throw new Error('Invalid E2EE room key length.');
	await cacheRoomKey(account, channelId, epoch, keyBytes);
	return keyBytes;
}

async function buildRoomEnvelopes(account: string, channelId: string, status: E2eeRoomStatus, epoch: number, roomKey: Uint8Array, allowNewDevices: boolean, withoutAiAccounts: number[]) {
	const missing = status.missingUserIds.filter((id) => !withoutAiAccounts.includes(id));
	if (missing.length) {
		throw new Error(`Every participant must open an updated Wabi client before E2EE can start. Missing E2EE devices for user IDs: ${missing.join(', ')}`);
	}
	await pinDevices(account, status.devices, allowNewDevices);
	const identity = await ensureE2eeDeviceRegistered(account);
	return Promise.all(status.devices.map((device) => wrapRoomKey(
		channelId, epoch, status.currentMembershipRevision, roomKey, device, identity,
	)));
}

/**
 * The number of a new key. Keys are looked up by it, so none may ever come twice. Counting on is not enough: a device
 * that was away, or a server that was put back to an earlier day, knows a lower number than the others. So it is the time.
 * A clock that is far ahead stops short of the highest first number the server takes (2^32 - 1), which leaves room to go on.
 */
const freeEpoch = (after: number): number => {
	const now = Math.min(Math.floor(Date.now() / 1000), 0xf0000000);
	// Where the last one is ahead of this clock, "one more" can have been given before the server was put back. So it is some more there.
	return after < now + 60 ? Math.max(after + 1, now) : after + 1 + crypto.getRandomValues(new Uint16Array(1))[0];
};

async function setRoom(account: string, channelId: string, rekey: boolean, allowNewDevices: boolean, withoutAiAccounts: number[] = [], byItself = false): Promise<E2eeRoomStatus> {
	const ask = async () => {
		const identity = await ensureE2eeDeviceRegistered(account);
		stillAt(account);
		const status = await askHowItIs(channelId, false, true);
		stillAt(account);
		return { identity, status };
	};
	let { identity, status } = await ask();
	// The server lost this device since it was registered. That showed just now, so the second time it is registered again first.
	if (!lists(status, identity)) ({ identity, status } = await ask());
	// Somebody else was quicker. Or what it needs is a key update, and that asks about devices this one does not know.
	if (status.enabled && (!rekey || !status.needsRekey)) return status;
	// The server would turn it on all the same, and there is no way back.
	if (byItself && (status.serverReadableSelected || status.startsAgain === 'asked')) return status;
	if (!status.enabled && rekey) throw new Error('E2EE is not enabled in this conversation.');
	// Where the server lost the conversation this is its first key, and for the devices it is the next one.
	const first = !rekey || Boolean(status.startsAgain);
	const last = status.enabled ? status.epoch : 0;
	const epoch = status.freeEpochs ? freeEpoch(last) : last + 1;
	const roomKey = crypto.getRandomValues(new Uint8Array(32));
	const envelopes = await buildRoomEnvelopes(account, channelId, status, epoch, roomKey, allowNewDevices, withoutAiAccounts);
	const endpoint = first ? 'enable' : 'rekey';
	stillAt(account);
	// From here on only the server knows whether the conversation is still readable: the answer can get lost.
	if (!status.enabled) forgetReadable(channelId);
	await responseJson(await authorizedFetch(`/api/e2ee/channels/${encodeURIComponent(channelId)}/${endpoint}`, {
		method: 'POST',
		body: JSON.stringify({
			senderDeviceId: identity.deviceId,
			epoch,
			...(status.freeEpochs ? { basedOnEpoch: first ? 0 : last } : {}),
			membershipRevision: status.currentMembershipRevision,
			envelopes,
			// The server turns encryption on only when these are exactly the AI accounts there now.
			...(first ? { withoutAiAccountUserIds: status.startsAgain ? status.aiAccountUserIds ?? [] : withoutAiAccounts } : {}),
			// A choice for server-readable messages can have been made since the question. It goes before this.
			...(byItself ? { byItself } : {}),
		})
	}));
	await cacheRoomKey(account, channelId, epoch, roomKey);
	stillAt(account);
	const tried = new Set<number>();
	for (let old; (old = openedBefore(epoch, account, channelId, tried)); stillAt(account)) await old;
	// It is on. That stays known here, whatever becomes of the last question, or of one from before.
	newest.set(roomStatusStorageKey(channelId), ++questions);
	cacheRoomStatus(channelId, {
		...status, enabled: true, pendingDefault: false, serverReadableSelected: false, serverReadableAllowedByMe: false,
		epoch, membershipRevision: status.currentMembershipRevision, needsRekey: false, startsAgain: undefined, missingUserIds: [],
		keyEnvelopes: envelopes.filter((envelope) => envelope.recipientDeviceId === identity.deviceId),
	});
	return askForRoomStatus(channelId, true);
}

/** How often a conversation's "not encrypted" was forgotten: this device or somebody else turns encryption on. An answer to a question from before says nothing about afterwards. */
const forgotten = new Map<string, number>();
/** Conversations whose encryption is being turned on. What is sent there meanwhile waits until that is through, and is sealed. */
const turningOn = new Map<string, Promise<unknown>>();
async function turnedOn(key: string): Promise<void> {
	while (turningOn.has(key)) await turningOn.get(key);
}

/**
 * Explicit user action: first-time enabling accepts/pins the currently shown participant devices.
 * `withoutAiAccounts` are the AI accounts the person was told get no key. Never fill it in for them.
 * What starts `byItself` leaves a conversation alone where somebody chose server-readable messages.
 */
export async function enableE2eeRoom(channelId: string, withoutAiAccounts: number[] = [], { byItself = false } = {}): Promise<E2eeRoomStatus> {
	const account = e2eeClientRealmKey();
	const key = roomStatusStorageKey(channelId);
	// One after the other: the second one finds it done.
	const attempt = Promise.resolve(turningOn.get(key)).then(() => setRoom(account, channelId, false, true, withoutAiAccounts, byItself));
	const through = attempt.catch(() => {});
	turningOn.set(key, through);
	try { return await attempt; }
	finally { if (turningOn.get(key) === through) turningOn.delete(key); }
}

/**
 * Rekey refuses newly introduced device identities unless the caller explicitly approves them. What starts `byItself` gives back
 * how things stand where somebody chose server-readable messages since the server lost the conversation.
 */
export async function rekeyE2eeRoom(channelId: string, allowNewDevices = false, byItself = false): Promise<E2eeRoomStatus> {
	const account = e2eeClientRealmKey();
	try { return await setRoom(account, channelId, true, allowNewDevices, [], byItself); }
	catch (error) {
		stillAt(account);
		// Of two devices that make a key at the same time the server takes one. The other goes on with that.
		const now = error.status === 409 ? await askHowItIs(channelId, false, true) : null;
		stillAt(account);
		if (now?.enabled && (!now.needsRekey || (byItself && now.startsAgain === 'asked'))) return now;
		throw error;
	}
}

/**
 * New keys, because something is to be sent. The same standing choice the conversation view acts on (dm/dmSendPreferences.ts):
 * a device that appeared since the view last looked must not fail the send when the member chose to have keys updated for
 * the devices the server lists.
 */
async function keysToSendWith(channelId: string): Promise<E2eeRoomStatus> {
	const status = await rekeyE2eeRoom(channelId, autoUpdateKeysChosen(), true);
	if (status.startsAgain) throw new Error('Encryption has to start again, and only a person starts it: there is a button in the conversation.');
	return status;
}

export async function getE2eeSecuritySummary(channelId: string): Promise<{ status: E2eeRoomStatus; devices: Array<E2eeDeviceBundle & { fingerprint: string }> }> {
	const status = await getE2eeRoomStatus(channelId, false);
	const devices = await Promise.all(status.devices.map(async (device) => ({ ...device, fingerprint: await fingerprintDevice(device) })));
	return { status, devices };
}

function opaqueFileRefs(options: Record<string, unknown>): Array<{ fileUrl: string; fileName: string; fileSize: number }> {
	const refs: Array<{ fileUrl: string; fileName: string; fileSize: number }> = [];
	if (Array.isArray(options.files)) {
		for (const file of options.files as any[]) {
			if (typeof file?.fileUrl === 'string' && file.fileUrl) refs.push({ fileUrl: file.fileUrl, fileName: 'encrypted.bin', fileSize: 0 });
		}
	} else if (typeof options.fileUrl === 'string' && options.fileUrl) {
		refs.push({ fileUrl: options.fileUrl, fileName: 'encrypted.bin', fileSize: 0 });
	}
	return refs;
}

/** Null: it goes as it is, because the conversation is readable. `canWait`: it can stay on this device until somebody has said how the conversation stands. */
export async function encryptMessageForChannel(
	channelId: string, text: string, type: string, options: Record<string, unknown> = {}, canWait = false,
): Promise<null | { wireText: string; wireType: 'text'; wireOptions: Record<string, unknown>; epoch: number; membershipRevision: string }> {
	const account = e2eeClientRealmKey();
	await turnedOn(roomStatusStorageKey(channelId));
	stillAt(account);
	let status = await roomStatusForSealing(channelId, canWait);
	stillAt(account);
	if (!status.enabled) {
		// With every device ready it starts when somebody opens the conversation (dm/dmE2eeState.ts). Forwarding and sharing do not open it.
		if (status.pendingDefault) throw new Error(status.missingUserIds.length ? 'Encryption is pending. Wait for participants to prepare their devices, or explicitly choose server-readable messages.' : 'Encryption is pending. It starts when this conversation is opened.');
		if (status.serverReadableSelected && !status.serverReadableAllowedByMe) throw new Error('Confirm server-readable messages on your own device before sending.');
		return null;
	}
	if (status.needsRekey) status = await keysToSendWith(channelId);
	const identity = await identityIn(status, account);
	const roomKeyBytes = await currentRoomKey(account, channelId, status.epoch, status);
	const roomKey = await requireCrypto().importKey('raw', roomKeyBytes, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
	const payload: E2eePayload = { v: 1, text, type, options: sealedFields(options) };
	const iv = crypto.getRandomValues(new Uint8Array(12));
	const aad = messageAad(channelId, status.epoch, status.membershipRevision, identity.deviceId);
	const ciphertext = await requireCrypto().encrypt(
		{ name: 'AES-GCM', iv, additionalData: aad }, roomKey, encoder.encode(JSON.stringify(payload))
	);
	const unsigned: Omit<E2eeMessageEnvelope, 'signature'> = {
		v: 1,
		room: channelId,
		epoch: status.epoch,
		membershipRevision: status.membershipRevision,
		senderDeviceId: identity.deviceId,
		iv: bytesToBase64(iv),
		ciphertext: bytesToBase64(new Uint8Array(ciphertext)),
	};
	const envelope: E2eeMessageEnvelope = { ...unsigned, signature: await sign(identity.signingPrivateKey, messageCanonical(unsigned)) };
	stillAt(account);
	const refs = opaqueFileRefs(options);
	return {
		wireText: E2EE_MESSAGE_PREFIX + JSON.stringify(envelope),
		wireType: 'text',
		wireOptions: { encrypted: true, ...(refs.length ? { files: refs } : {}) },
		epoch: status.epoch,
		membershipRevision: status.membershipRevision,
	};
}

function parseEnvelope(content: string): E2eeMessageEnvelope | null {
	if (!content.startsWith(E2EE_MESSAGE_PREFIX)) return null;
	try {
		const value = JSON.parse(content.slice(E2EE_MESSAGE_PREFIX.length));
		if (value?.v !== 1 || typeof value.room !== 'string' || typeof value.senderDeviceId !== 'string') return null;
		return value as E2eeMessageEnvelope;
	} catch { return null; }
}

function pinnedSender(userId: number, deviceId: string, pinned: { encryptionPublicKey: string; signingPublicKey: string }): E2eeDeviceBundle {
	return {
		userId, deviceId, label: 'Previously verified device',
		encryptionPublicKey: pinned.encryptionPublicKey, signingPublicKey: pinned.signingPublicKey,
		createdAt: '', lastSeenAt: '', revokedAt: null,
	};
}

/**
 * Opening a conversation hydrates every loaded message at once. Asking the server for the room
 * status once per message made 50 messages 50 requests, which the API rate limit (10/s, burst
 * 20) and a remote connection turned into many seconds of raw envelopes on screen. One request
 * per conversation is shared by every message that needs it, and reused briefly.
 */
const HYDRATION_STATUS_REUSE_MS = 15_000;
type HydrationAnswer = { at: number; seq: number; status: Promise<E2eeRoomStatus> };
const hydrationStatuses = new Map<string, HydrationAnswer>();
let hydrationSeq = 0;

/**
 * The shared room status for hydrating messages in one conversation. With `newerThan`, a message
 * that the shared answer could not serve (a device or key period it did not list yet) gets an
 * answer started after that one: the first such message asks again, and every other message in
 * the same burst shares that new request instead of making its own.
 */
function hydrationRoomStatus(channelId: string, newerThan?: number): HydrationAnswer {
	const key = `${realm().key}|${channelId}`;
	const now = Date.now();
	const reuse = hydrationStatuses.get(key);
	if (reuse && (newerThan === undefined ? now - reuse.at < HYDRATION_STATUS_REUSE_MS : reuse.seq > newerThan)) return reuse;
	const answer: HydrationAnswer = { at: now, seq: ++hydrationSeq, status: roomStatusForReading(channelId) };
	hydrationStatuses.set(key, answer);
	// A failed request is not reused: the next message asks again.
	answer.status.catch(() => { if (hydrationStatuses.get(key) === answer) hydrationStatuses.delete(key); });
	return answer;
}

export async function prepareIncomingE2eeMessage(channelId: string, message: Message): Promise<E2eePreparedMessage> {
	const raw = String(message.text || '');
	// Without the envelope prefix this message is not ours to hydrate.
	if (!raw.startsWith(E2EE_MESSAGE_PREFIX)) return message;
	const envelope = parseEnvelope(raw);
	// A prefixed message whose envelope will not parse is still ciphertext
	// headed for the screen: never hand the raw envelope back to the
	// renderer. The store's contract is authenticated plaintext or a safe
	// failure marker, never the encrypted bytes.
	if (!envelope) return undecryptableMessage(message, 'envelope_did_not_parse', 'failed-check');
	// Nothing can be checked here, so nothing has failed a check, and the server need not be asked.
	if (!canKeepKeys()) return undecryptableMessage(message, 'no_webcrypto', 'no-key');
	try {
		if (envelope.room !== channelId) throw new Error('Encrypted message room mismatch.');
		const senderUserId = normalizeMessageUserId(message.userId);
		if (!senderUserId) throw new Error('Encrypted message sender identity is missing.');
		// Local first. With the sender's device pinned and this epoch's room key cached, the
		// message opens with no network at all. This is not a weaker check: when a pin exists,
		// the server's copy of that device can only match it (pinDevice refuses a change), so the
		// pinned key is the key either way. Only a missing pin or key needs the room status.
		const account = e2eeClientRealmKey();
		const pinned = pinnedDeviceKeys(account, senderUserId, envelope.senderDeviceId);
		const cachedKey = pinned ? await cachedRoomKey(account, channelId, envelope.epoch) : null;
		stillAt(account);
		let status: E2eeRoomStatus | null = null;
		let sender: E2eeDeviceBundle;
		if (pinned && cachedKey) {
			sender = pinnedSender(senderUserId, envelope.senderDeviceId, pinned);
		} else {
			// One status request per conversation serves every message opening at the same time.
			// A device or key period newer than that answer asks once more, fresh.
			const shared = hydrationRoomStatus(channelId);
			status = await shared.status;
			stillAt(account);
			const findSender = (room: E2eeRoomStatus) => room.devices.find((device) => device.userId === senderUserId && device.deviceId === envelope.senderDeviceId);
			if ((!findSender(status) && !pinned) || status.epoch < envelope.epoch) status = await hydrationRoomStatus(channelId, shared.seq).status;
			const listed = findSender(status);
			if (!listed && !pinned) throw new Error('Sender device is not known to this E2EE conversation.');
			sender = listed ?? pinnedSender(senderUserId, envelope.senderDeviceId, pinned!);
			await pinDevice(account, sender, true);
		}
		const unsigned: Omit<E2eeMessageEnvelope, 'signature'> = { ...envelope } as any;
		delete (unsigned as any).signature;
		if (!await verify(sender.signingPublicKey, messageCanonical(unsigned), envelope.signature)) {
			throw new Error('Encrypted message signature verification failed.');
		}
		const keyBytes = cachedKey ?? await currentRoomKey(account, channelId, envelope.epoch, status ?? undefined);
		const key = await requireCrypto().importKey('raw', keyBytes, { name: 'AES-GCM' }, false, ['decrypt']);
		const clear = await requireCrypto().decrypt(
			{
				name: 'AES-GCM',
				iv: base64ToBytes(envelope.iv),
				additionalData: messageAad(channelId, envelope.epoch, envelope.membershipRevision, envelope.senderDeviceId),
			},
			key,
			base64ToBytes(envelope.ciphertext),
		);
		const payload = JSON.parse(decoder.decode(clear)) as E2eePayload;
		if (payload?.v !== 1 || typeof payload.text !== 'string' || typeof payload.type !== 'string') throw new Error('Invalid decrypted message payload.');
		const read = {
			...(sealedFields(payload.options || {}) as Partial<Message>),
			text: payload.text,
			type: payload.type as Message['type'],
			encrypted: true,
			e2ee: true,
			e2eeVerified: true,
			e2eeEpoch: envelope.epoch,
			e2eeSenderDeviceId: envelope.senderDeviceId,
			// A row that could not be read earlier (a late key, a slow network) is readable now.
			e2eeUnreadable: undefined,
			e2eeError: undefined,
		};
		return rememberE2eeRead(markE2eeObserved({ ...message, ...read }), raw, read);
	} catch (error) {
		// Nothing is wrong with the message. It stays closed, and whoever is signed in now opens it with their own key.
		if (error instanceof E2eeElsewhereError) throw error;
		const detail = error instanceof Error ? error.message : 'Unable to decrypt message.';
		return undecryptableMessage(message, detail, classifyUnreadable(error));
	}
}

/**
 * The one shape the renderer may see for an envelope we cannot open. A raw
 * prefix on the text marks ciphertext, and ciphertext must never reach the
 * screen, the search index, or a notification.
 */
function undecryptableMessage(message: Message, detail: string, kind: E2eeUnreadableClass): E2eePreparedMessage {
	return forgetE2eeRead(markE2eeObserved({
		...message,
		text: unreadableMessageText(kind),
		type: 'text' as Message['type'],
		encrypted: true,
		e2ee: true,
		e2eeVerified: false,
		e2eeError: detail,
		e2eeUnreadable: kind
	}));
}

function chunkIv(prefix: Uint8Array, index: number): Uint8Array {
	const iv = new Uint8Array(12);
	iv.set(prefix.slice(0, 8), 0);
	new DataView(iv.buffer).setUint32(8, index, false);
	return iv;
}

function fileAad(channelId: string, epoch: number, fileId: string, index: number): Uint8Array {
	return encoder.encode(`wabi-e2ee-file-v1|${channelId}|${epoch}|${fileId}|${index}`);
}

export interface SealedAttachment { file: File; metadata: E2eeAttachmentMeta; originalName: string }

/** `before`: this same file as it was sealed for a try that did not get through. It is given back while the conversation still has that key. */
export async function encryptAttachmentForChannel(
	channelId: string, file: File, before?: SealedAttachment,
): Promise<null | SealedAttachment> {
	const account = e2eeClientRealmKey();
	await turnedOn(roomStatusStorageKey(channelId));
	stillAt(account);
	// Only the answer says that a file may go up as it is, as for words (roomStatusForSealing).
	let status = await getE2eeRoomStatus(channelId, 'sealed');
	stillAt(account);
	if (!status.enabled) {
		if (status.pendingDefault) throw new Error('Encryption is pending. The file was not uploaded. Wait for participants or choose server-readable messages.');
		if (status.serverReadableSelected && !status.serverReadableAllowedByMe) throw new Error('Confirm server-readable messages before uploading a file.');
		return null;
	}
	if (status.needsRekey) status = await keysToSendWith(channelId);
	const keyBytes = await currentRoomKey(account, channelId, status.epoch, status);
	if (before?.metadata.epoch === status.epoch) return before;
	const key = await requireCrypto().importKey('raw', keyBytes, { name: 'AES-GCM' }, false, ['encrypt']);
	const noncePrefix = crypto.getRandomValues(new Uint8Array(8));
	const fileId = crypto.randomUUID();
	const parts: ArrayBuffer[] = [];
	let index = 0;
	for (let offset = 0; offset < file.size; offset += FILE_CHUNK_SIZE, index += 1) {
		const plain = await file.slice(offset, Math.min(offset + FILE_CHUNK_SIZE, file.size)).arrayBuffer();
		parts.push(await requireCrypto().encrypt({
			name: 'AES-GCM', iv: chunkIv(noncePrefix, index), additionalData: fileAad(channelId, status.epoch, fileId, index),
		}, key, plain));
	}
	stillAt(account);
	const opaqueName = `e2ee-${crypto.randomUUID()}.wabi`;
	const encryptedFile = new File(parts, opaqueName, { type: 'application/octet-stream', lastModified: file.lastModified });
	const prefix = bytesToBase64(noncePrefix);
	const metadata: E2eeAttachmentMeta = {
		scheme: 'dm-e2ee-v1',
		iv: prefix,
		mimeType: file.type || 'application/octet-stream',
		originalSize: file.size,
		epoch: status.epoch,
		chunkSize: FILE_CHUNK_SIZE,
		noncePrefix: prefix,
		fileId,
	};
	return { file: encryptedFile, metadata, originalName: file.name };
}

export async function decryptAttachmentBlob(
	// Input is the base protocol meta: receivers only know what rode on the
	// message, and the runtime checks below reject anything incomplete.
	channelId: string, encrypted: Blob, metadata: AttachmentEncryptionMeta,
): Promise<Blob> {
	const epoch = Number(metadata.epoch || 0);
	// 0 is a real size: an empty file has no parts to check, so it has to arrive empty.
	const originalSize = metadata.originalSize == null ? Number.NaN : Number(metadata.originalSize);
	const chunkSize = Number(metadata.chunkSize || FILE_CHUNK_SIZE);
	const fileId = String(metadata.fileId || '');
	const prefix = base64ToBytes(String(metadata.noncePrefix || metadata.iv || ''));
	const sizeKnown = Number.isSafeInteger(originalSize) && (originalSize > 0 || (originalSize === 0 && encrypted.size === 0));
	if (!epoch || !sizeKnown || !fileId || prefix.length !== 8 || !chunkSize) throw new Error('Encrypted attachment metadata is incomplete.');
	const keyBytes = await currentRoomKey(e2eeClientRealmKey(), channelId, epoch);
	const key = await requireCrypto().importKey('raw', keyBytes, { name: 'AES-GCM' }, false, ['decrypt']);
	const parts: ArrayBuffer[] = [];
	const chunks = Math.ceil(originalSize / chunkSize);
	let encryptedOffset = 0;
	for (let index = 0; index < chunks; index += 1) {
		const plainLength = Math.min(chunkSize, originalSize - index * chunkSize);
		const cipherLength = plainLength + 16;
		const cipher = await encrypted.slice(encryptedOffset, encryptedOffset + cipherLength).arrayBuffer();
		encryptedOffset += cipherLength;
		parts.push(await requireCrypto().decrypt({
			name: 'AES-GCM', iv: chunkIv(prefix, index), additionalData: fileAad(channelId, epoch, fileId, index),
		}, key, cipher));
	}
	return new Blob(parts, { type: metadata.mimeType || 'application/octet-stream' });
}

/** Web/Tauri clients can show this caveat beside the E2EE badge. */
export const E2EE_CLIENT_INTEGRITY_NOTE =
	'Experimental encryption: the complete messaging and attachment path has not been independently verified. Do not rely on it to hide content from the operator. A malicious web server can also serve modified client code.';
