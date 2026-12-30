/** An older private chat turns its encryption on as it opens. What the rest of the app hears of that. */
import { beforeEach, expect, mock, test } from 'bun:test';
import type { E2eeRoomStatus } from '$lib/e2ee';

const readable: E2eeRoomStatus = { enabled: false, pendingDefault: false, serverReadableSelected: false, epoch: 0, membershipRevision: '', currentMembershipRevision: '', needsRekey: false, devices: [], missingUserIds: [], keyEnvelopes: [], downgradeAllowed: false };
const encrypted: E2eeRoomStatus = { ...readable, enabled: true, epoch: 1 };
let answers: E2eeRoomStatus[] = [];
let turnOn: () => Promise<E2eeRoomStatus> = async () => encrypted;

mock.module('$lib/e2ee', () => ({
	e2eeClientRealmKey: () => 'https://here.test|1',
	storedE2eeRoomStatus: () => null,
	ensureE2eeDeviceRegistered: async () => {},
	getE2eeRoomStatus: async () => answers.shift(),
	enableE2eeRoom: () => turnOn(),
	rekeyE2eeRoom: async () => encrypted,
	allowServerReadableRoom: async () => {},
	setAlbumsAgreement: async () => {}
}));
const { cachedE2eeStatus, clearE2eeCache, e2eeStatusRevision, prepareNewConversationEncryption } = await import('./dmE2eeState');

let heard: Array<E2eeRoomStatus | null> = [];
e2eeStatusRevision.subscribe(() => { heard.push(cachedE2eeStatus('dm-1')); });
beforeEach(() => { clearE2eeCache(); heard = []; turnOn = async () => encrypted; });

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
