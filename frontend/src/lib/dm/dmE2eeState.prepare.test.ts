/** An older private chat turns its encryption on as it opens. What the rest of the app hears of that. */
import { beforeEach, expect, mock, test } from 'bun:test';
import type { E2eeRoomStatus } from '$lib/e2ee';

const readable: E2eeRoomStatus = { enabled: false, pendingDefault: false, serverReadableSelected: false, epoch: 0, membershipRevision: '', currentMembershipRevision: '', needsRekey: false, devices: [], missingUserIds: [], keyEnvelopes: [], downgradeAllowed: false };
const encrypted: E2eeRoomStatus = { ...readable, enabled: true, epoch: 1 };
let who = 1;
let answers: Array<E2eeRoomStatus | Error> = [];
let turnOn: (how: { byItself?: boolean }) => Promise<E2eeRoomStatus> = async () => encrypted;
let device: () => Promise<void> = async () => {};
let rekeyed: unknown[][] = [];
/** What the real one writes down of every answer, for the next start. */
let stored: E2eeRoomStatus | null = null;

mock.module('$lib/e2ee', () => ({
	e2eeClientRealmKey: () => `https://here.test|${who}`,
	storedE2eeRoomStatus: () => stored,
	ensureE2eeDeviceRegistered: () => device(),
	forgetReadable: () => { if (!stored?.enabled) stored = null; },
	getE2eeRoomStatus: async () => {
		const answer = answers.shift() ?? null;
		if (answer instanceof Error) throw answer;
		return stored = answer;
	},
	enableE2eeRoom: (_channel: string, _ai: number[], how: { byItself?: boolean }) => turnOn(how),
	rekeyE2eeRoom: async (...how: unknown[]) => { rekeyed.push(how); return encrypted; },
	allowServerReadableRoom: async () => {},
	setAlbumsAgreement: async () => {}
}));
const { askForKeyAgain, cachedE2eeStatus, clearE2eeCache, e2eeStatusRevision, encryptionIsOn, ensureE2eeStatus, keyIsNewHere, prepareNewConversationEncryption, timesToLook, refreshE2eeStatus, rekeyE2ee, turnOnE2ee, whyNoKeyHere, worthAnotherLook } = await import('./dmE2eeState');
const { dmEncryptionError } = await import('./dmConversationCopy');

let heard: Array<E2eeRoomStatus | null> = [];
e2eeStatusRevision.subscribe(() => { heard.push(cachedE2eeStatus('dm-1')); });
beforeEach(() => { who = 1; stored = null; clearE2eeCache(); heard = []; turnOn = async () => encrypted; device = async () => {}; });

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

test('where somebody else was faster their choice counts; where it fails for good the caller hears why, and how things stand is known', async () => {
	turnOn = async () => { throw new Error('E2EE request failed (409).'); };
	answers = [readable, encrypted];
	expect(await prepareNewConversationEncryption('dm-1')).toEqual(encrypted);
	expect(heard).toEqual([encrypted]);
	answers = [readable, readable];
	await expect(prepareNewConversationEncryption('dm-1')).rejects.toThrow('409');
	expect(cachedE2eeStatus('dm-1')).toEqual(readable);
});

test('the button counts as pressed when only the answer to it was lost', async () => {
	turnOn = async () => { throw new TypeError('Failed to fetch'); };
	answers = [encrypted];
	expect(await turnOnE2ee('dm-1', [5])).toEqual(encrypted);
	answers = [readable];
	await expect(turnOnE2ee('dm-1', [5])).rejects.toThrow('Failed to fetch');
});

test('where somebody chose server-readable: the button says when it failed, and what starts by itself gives way', async () => {
	const chosen = { ...readable, serverReadableSelected: true };
	turnOn = async () => { throw new Error('E2EE request failed (403).'); };
	for (const next of [chosen, new Error('Failed to fetch')]) {
		answers = [next];
		await expect(turnOnE2ee('dm-1')).rejects.toThrow('403');
	}
	answers = [readable, chosen];
	expect(await prepareNewConversationEncryption('dm-1')).toEqual(chosen);
	turnOn = async ({ byItself }) => byItself ? chosen : encrypted;
	answers = [readable];
	expect(await prepareNewConversationEncryption('dm-1')).toEqual(chosen);
	expect(await turnOnE2ee('dm-1')).toEqual(encrypted);
});

test('the button tells "it is not on" apart from "nobody knows"', async () => {
	turnOn = async () => { throw new TypeError('Failed to fetch'); };
	const said = async (next: E2eeRoomStatus | Error) => {
		answers = [next];
		return dmEncryptionError('enable', await turnOnE2ee('dm-1').catch((error) => error));
	};
	expect(await said(readable)).toMatchObject({ title: "Couldn't turn on encryption", text: 'Nothing changed. Try again.' });
	expect(await said(new TypeError('Failed to fetch'))).toMatchObject({ title: "Couldn't check whether encryption is on now", text: 'The server did not answer. Try again.' });
});

test('when the server says that it is on, an older "readable" counts no longer, and what knows more stays', async () => {
	answers = [{ ...readable, missingUserIds: [7] }];
	await prepareNewConversationEncryption('dm-1');
	encryptionIsOn('dm-1');
	expect(cachedE2eeStatus('dm-1')).toBeNull();
	answers = [encrypted];
	await prepareNewConversationEncryption('dm-1');
	encryptionIsOn('dm-1');
	expect(cachedE2eeStatus('dm-1')).toEqual(encrypted);
	// Somebody made the new keys that it waited for. What is written down for the next start has none of that.
	answers = [{ ...encrypted, needsRekey: true, startsAgain: 'itself' }];
	await refreshE2eeStatus('dm-1');
	stored = encrypted;
	encryptionIsOn('dm-1');
	expect(cachedE2eeStatus('dm-1')).toEqual(encrypted);
});

test('new keys: the button accepts the devices that are shown, and what nobody pressed says so', async () => {
	rekeyed = [];
	expect(await rekeyE2ee('dm-1')).toEqual(encrypted);
	await rekeyE2ee('dm-1', true);
	expect(rekeyed).toEqual([['dm-1', true, false], ['dm-1', true, true]]);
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

test('once another device was removed, one that was refused asks again and every view hears it; one that has a key asks nothing', async () => {
	let asked = 0;
	device = async () => { asked += 1; throw new Error('E2EE devices are limited to 8 active devices per account'); };
	answers = [encrypted];
	await prepareNewConversationEncryption('dm-1');
	heard = [];
	await askForKeyAgain();
	expect([asked, heard.length, Boolean(whyNoKeyHere())]).toEqual([2, 0, true]);
	device = async () => { asked += 1; };
	await askForKeyAgain();
	expect([asked, heard.length, whyNoKeyHere()]).toEqual([3, 1, null]);
	await askForKeyAgain();
	expect(asked).toBe(3);
});

test('after a refusal a room stays shut until its status was asked for with the new key', async () => {
	device = async () => { throw new Error('E2EE devices are limited to 8 active devices per account'); };
	answers = [encrypted];
	await prepareNewConversationEncryption('dm-1');
	expect(keyIsNewHere('dm-1')).toBe(false); // the refusal itself keeps it shut
	// This question goes out before the key is there, and its answer comes after.
	answers = [encrypted];
	const early = refreshE2eeStatus('dm-1');
	device = async () => {};
	await askForKeyAgain();
	await early;
	expect([whyNoKeyHere(), keyIsNewHere('dm-1'), keyIsNewHere('dm-2')]).toEqual([null, true, true]);
	// A look that gets no answer opens nothing.
	answers = [new TypeError('Failed to fetch')];
	await expect(prepareNewConversationEncryption('dm-1')).rejects.toThrow('fetch');
	expect(keyIsNewHere('dm-1')).toBe(true);
	const needsNewKeys = { ...encrypted, needsRekey: true };
	answers = [needsNewKeys];
	expect(await prepareNewConversationEncryption('dm-1')).toEqual(needsNewKeys);
	expect([keyIsNewHere('dm-1'), keyIsNewHere('dm-2')]).toEqual([false, true]);
	clearE2eeCache();
	expect(keyIsNewHere('dm-2')).toBe(false);
});

test('the line drops while it asks for the key again: shut, and the next look asks once more', async () => {
	device = async () => { throw new Error('E2EE devices are limited to 8 active devices per account'); };
	answers = [encrypted];
	await prepareNewConversationEncryption('dm-1');
	device = async () => { throw new TypeError('Failed to fetch'); };
	await expect(askForKeyAgain()).rejects.toThrow('fetch');
	expect([whyNoKeyHere(), keyIsNewHere('dm-1')]).toEqual([null, true]);
	// A status alone opens nothing: the key is not there yet.
	answers = [encrypted];
	await refreshE2eeStatus('dm-1');
	expect(keyIsNewHere('dm-1')).toBe(true);
	device = async () => {};
	answers = [encrypted];
	await prepareNewConversationEncryption('dm-1');
	expect([whyNoKeyHere(), keyIsNewHere('dm-1')]).toEqual([null, false]);
});

test('the small chat hears it too: whoever only asks for the status gets a new one once the key is there', async () => {
	device = async () => { throw new Error('E2EE devices are limited to 8 active devices per account'); };
	answers = [encrypted];
	await prepareNewConversationEncryption('dm-1');
	device = async () => {};
	await askForKeyAgain();
	answers = [encrypted];
	ensureE2eeStatus('dm-1');
	await new Promise((resolve) => setTimeout(resolve, 5));
	expect(keyIsNewHere('dm-1')).toBe(false);
});

test('a status asked for while the key was missing does not count as fresh: the small chat asks again once the line is back', async () => {
	device = async () => { throw new Error('E2EE devices are limited to 8 active devices per account'); };
	answers = [encrypted];
	await prepareNewConversationEncryption('dm-1');
	device = async () => { throw new TypeError('Failed to fetch'); };
	await expect(askForKeyAgain()).rejects.toThrow('fetch');
	answers = [{ ...encrypted, epoch: 2 }];
	ensureE2eeStatus('dm-1');
	await new Promise((resolve) => setTimeout(resolve, 5));
	expect([cachedE2eeStatus('dm-1')?.epoch, keyIsNewHere('dm-1')]).toEqual([2, true]);
});

test('somebody else signs in meanwhile: what is found out belongs to neither of them, and nothing is turned on', async () => {
	for (const step of ['key', 'on'] as const) {
		who = 1;
		answers = [readable, encrypted];
		device = async () => { if (step === 'key') who = 2; };
		turnOn = async () => { if (step === 'key') throw new Error('must not be turned on'); who = 2; throw new TypeError('Failed to fetch'); };
		await expect(prepareNewConversationEncryption('dm-1')).rejects.toThrow('somebody else');
		stored = null;
		expect([answers.length, cachedE2eeStatus('dm-1')]).toEqual([step === 'key' ? 2 : 1, null]);
	}
});

test('a device that is missing in the list asks also where nobody heard of a refusal', async () => {
	let asked = 0;
	device = async () => { asked += 1; };
	await askForKeyAgain();
	await askForKeyAgain(true);
	expect(asked).toBe(1);
});

test('looked at again by itself: what nobody knows yet, and what still waits for somebody', () => {
	const chosen = { ...readable, serverReadableSelected: true };
	expect([null, readable, encrypted, chosen].map((status) => worthAnotherLook(status, null))).toEqual([true, true, false, false]);
	expect([null, readable, encrypted, chosen].map((status) => worthAnotherLook(status, new Error('no key')))).toEqual([true, false, false, false]);
	// New keys: with everybody there this device makes them, or a person does.
	const needs = { ...encrypted, needsRekey: true };
	expect([needs, { ...needs, missingUserIds: [7] }].map((status) => worthAnotherLook(status, null))).toEqual([false, true]);
	expect(worthAnotherLook({ ...needs, missingUserIds: [7] }, new Error('no key'))).toBe(false);
});

test('the longer nothing changes, the more seldom a view looks, until something happens', () => {
	const looks = timesToLook();
	const looked = (from: number, to: number) => Array.from({ length: (to - from) / 5 }, (_, step) => from + step * 5).filter((second) => looks.due(second * 1000));
	expect(looked(5, 200)).toEqual([5, 10, 20, 40, 75, 135, 195]);
	looks.again();
	expect(looked(200, 220)).toEqual([200, 205, 215]);
});
