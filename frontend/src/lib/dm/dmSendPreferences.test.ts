import { expect, test } from 'bun:test';
import { automaticGateAction, automaticGateKey } from './dmSendPreferences';

const base = {
	enabled: false, needsRekey: false, pendingDefault: false, serverReadableSelected: false,
	serverReadableAllowedByMe: false, missingUserIds: [] as number[], currentMembershipRevision: '7',
	devices: [{ userId: 2, deviceId: 'b' }, { userId: 1, deviceId: 'a' }] as any,
};
const both = { autoUpdateKeys: true, readableByDefault: true };
const neither = { autoUpdateKeys: false, readableByDefault: false };

test('an encrypted conversation only ever gets a key update, never a step toward server-readable', () => {
	const needs = { ...base, enabled: true, needsRekey: true };
	expect(automaticGateAction(needs, both)).toBe('rekey');
	expect(automaticGateAction(needs, { autoUpdateKeys: false, readableByDefault: true })).toBeNull();
	expect(automaticGateAction({ ...needs, missingUserIds: [9] }, both)).toBeNull();
	expect(automaticGateAction({ ...base, enabled: true }, both)).toBeNull();
	// flags a lying or stale status might carry do not matter once encryption is on
	expect(automaticGateAction({ ...base, enabled: true, pendingDefault: true, serverReadableSelected: true }, both)).toBeNull();
});

test('a conversation that the server has forgotten starts again by itself, unless somebody chose server-readable there since', () => {
	const again = { ...base, enabled: true, needsRekey: true, startsAgain: 'itself' as const };
	expect(automaticGateAction(again, both)).toBe('rekey');
	expect(automaticGateAction(again, neither)).toBeNull();
	expect(automaticGateAction({ ...again, startsAgain: 'asked' }, both)).toBeNull();
	// A key update that was tried there before does not count as this one.
	expect(automaticGateKey('dm-1', 'rekey', again)).not.toBe(automaticGateKey('dm-1', 'rekey', { ...again, startsAgain: undefined }));
});

test('without https this device has no key to update with, and what the person chose for new chats still holds', () => {
	const { crypto } = globalThis;
	const put = (value: unknown) => Object.defineProperty(globalThis, 'crypto', { configurable: true, writable: true, value });
	put({});
	try {
		expect(automaticGateAction({ ...base, enabled: true, needsRekey: true }, both)).toBeNull();
		expect(automaticGateAction({ ...base, pendingDefault: true }, both)).toBe('server-readable');
		expect(automaticGateAction({ ...base, pendingDefault: true }, neither)).toBeNull();
	} finally { put(crypto); }
});

test('server-readable is chosen automatically only by the standing choice, off by default', () => {
	const pending = { ...base, pendingDefault: true };
	const confirm = { ...base, serverReadableSelected: true };
	expect(automaticGateAction(pending, neither)).toBeNull();
	expect(automaticGateAction(pending, { autoUpdateKeys: true, readableByDefault: false })).toBeNull();
	expect(automaticGateAction(pending, both)).toBe('server-readable');
	expect(automaticGateAction(confirm, both)).toBe('server-readable');
	expect(automaticGateAction({ ...confirm, serverReadableAllowedByMe: true }, both)).toBeNull();
	expect(automaticGateAction(null, both)).toBeNull();
});

test('one attempt per conversation state', () => {
	const a = automaticGateKey('dm-1', 'rekey', base);
	expect(automaticGateKey('dm-1', 'rekey', { ...base, devices: [...base.devices].reverse() })).toBe(a);
	expect(automaticGateKey('dm-1', 'rekey', { ...base, devices: [...base.devices, { userId: 1, deviceId: 'c' }] as any })).not.toBe(a);
	expect(automaticGateKey('dm-1', 'rekey', { ...base, currentMembershipRevision: '8' })).not.toBe(a);
	expect(automaticGateKey('dm-2', 'rekey', base)).not.toBe(a);
});
