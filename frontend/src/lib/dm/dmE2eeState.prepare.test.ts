/** An older private chat turns its encryption on as it opens. What the rest of the app hears of that. */
import { beforeEach, expect, mock, test } from 'bun:test';
import type { E2eeRoomStatus } from '$lib/e2ee';

const readable: E2eeRoomStatus = { enabled: false, pendingDefault: false, serverReadableSelected: false, epoch: 0, membershipRevision: '', currentMembershipRevision: '', needsRekey: false, devices: [], missingUserIds: [], keyEnvelopes: [], downgradeAllowed: false };
const encrypted: E2eeRoomStatus = { ...readable, enabled: true, epoch: 1 };
let answers: E2eeRoomStatus[] = [];
let turnOn: () => Promise<E2eeRoomStatus> = async () => encrypted;
let device: () => Promise<void> = async () => {};
/** What the real one writes down of every answer, for the next start. */
let stored: E2eeRoomStatus | null = null;

mock.module('$lib/e2ee', () => ({
	e2eeClientRealmKey: () => 'https://here.test|1',
	storedE2eeRoomStatus: () => stored,
	ensureE2eeDeviceRegistered: () => device(),
	getE2eeRoomStatus: async () => (stored = answers.shift() ?? null),
	enableE2eeRoom: () => turnOn(),
	rekeyE2eeRoom: async () => encrypted,
	allowServerReadableRoom: async () => {},
	setAlbumsAgreement: async () => {}
}));
const { cachedE2eeStatus, clearE2eeCache, e2eeStatusRevision, prepareNewConversationEncryption, whyNoKeyHere, worthAnotherLook } = await import('./dmE2eeState');

let heard: Array<E2eeRoomStatus | null> = [];
e2eeStatusRevision.subscribe(() => { heard.push(cachedE2eeStatus('dm-1')); });
beforeEach(() => { stored = null; clearE2eeCache(); heard = []; turnOn = async () => encrypted; device = async () => {}; });

test('nobody hears that it was readable before it is encrypted', async () => {
	answers = [readable];
	expect(await prepareNewConversationEncryption('dm-1')).toEqual(encrypted);
	expect(heard).toEqual([encrypted]);
});

test('it is left alone while somebody has no device yet, and that is what the others hear', async () => {
	const waiting = { ...readable, missingUserIds: [7] };
	answers = [waiting];
	turnOn = async () => { throw new Error('must not be turned on'); };
	expect(await prepareNewConversationEncryption('dm-1')).toEqual(waiting);
	expect(heard).toEqual([waiting]);
});

test('where somebody else was faster their choice counts; where it fails for good the caller hears why', async () => {
	turnOn = async () => { throw new Error('E2EE request failed (409).'); };
	answers = [readable, encrypted];
	expect(await prepareNewConversationEncryption('dm-1')).toEqual(encrypted);
	expect(heard).toEqual([encrypted]);
	answers = [readable, readable];
	await expect(prepareNewConversationEncryption('dm-1')).rejects.toThrow('409');
});

test('a second view that opens meanwhile finds it unknown, not readable', async () => {
	answers = [readable];
	let meanwhile: E2eeRoomStatus | null | undefined;
	turnOn = async () => { meanwhile = cachedE2eeStatus('dm-1'); return encrypted; };
	await prepareNewConversationEncryption('dm-1');
	expect([meanwhile, cachedE2eeStatus('dm-1')]).toEqual([null, encrypted]);
});

test('a device that gets no key: what needs none is open, the rest says why, and a dropped line changes neither', async () => {
	const refusal = new Error('E2EE devices are limited to 8 active devices per account');
	device = async () => { throw refusal; };
	turnOn = async () => { throw new Error('must not be turned on'); };
	for (const status of [readable, encrypted, { ...readable, pendingDefault: true }]) {
		answers = [status];
		expect(await prepareNewConversationEncryption('dm-1')).toEqual(status);
		expect(whyNoKeyHere()).toBe(refusal);
	}
	device = async () => { throw new Error('Failed to fetch'); };
	await expect(prepareNewConversationEncryption('dm-1')).rejects.toThrow('Failed to fetch');
	expect(whyNoKeyHere()).toBe(refusal);
	device = async () => {};
	answers = [encrypted];
	await prepareNewConversationEncryption('dm-1');
	expect(whyNoKeyHere()).toBeNull();
});

test('looked at again by itself: what nobody knows yet, and what still waits for somebody', () => {
	const chosen = { ...readable, serverReadableSelected: true };
	expect([null, readable, encrypted, chosen].map((status) => worthAnotherLook(status, null))).toEqual([true, true, false, false]);
	expect([null, readable, encrypted, chosen].map((status) => worthAnotherLook(status, new Error('no key')))).toEqual([true, false, false, false]);
});
