import { expect, test } from 'bun:test';
import { askForCodesLater, codesAreDue, ownPlaceShut } from './ownerReminder';
import { rememberSharedAddress } from './desktopHostFlow';
import type { HostStatus } from './hosting/status';

function store() {
	const kept = new Map<string, string>();
	return { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => void kept.set(key, value) };
}
const at = (day: number, hour: number) => new Date(2027, 0, day, hour).getTime();
const HERE = 'http://127.0.0.1:4000', THERE = 'https://wabi.example';

test('the codes are asked for from the second day on, and "Later" is a week', () => {
	const kept = store();
	const due = (day: number, hour: number, account = 1) => codesAreDue(kept, HERE, account, at(day, hour));
	expect([due(4, 18), due(4, 23), due(5, 9)]).toEqual([false, false, true]);
	askForCodesLater(kept, HERE, 1, at(5, 9));
	expect([due(5, 10), due(12, 8), due(12, 10)]).toEqual([false, false, true]);
	// Another account and another server begin on their own.
	expect(due(12, 10, 2)).toBe(false);
	expect(codesAreDue(kept, THERE, 1, at(12, 10))).toBe(false);
});

test('a place started just before midnight is not in its second day a minute later', () => {
	const kept = store();
	const due = (time: number) => codesAreDue(kept, HERE, 1, time);
	expect([due(at(4, 23)), due(at(5, 0)), due(at(5, 6)), due(at(5, 7))]).toEqual([false, false, false, true]);
});

test('without a store nothing is asked and nothing breaks', () => {
	const broken = { getItem: () => { throw new Error('no store'); }, setItem: () => { throw new Error('no store'); } };
	expect(codesAreDue(broken, HERE, 1)).toBe(false);
	expect(() => askForCodesLater(broken, HERE, 1)).not.toThrow();
});

test('the place on this computer is only spoken of from somewhere else, and when friends were let in before', () => {
	const kept = store();
	const host = (change: Partial<HostStatus> = {}) => ({ running: false, ready: false, setupRequired: null, localUrl: HERE, sharing: 'local', error: null, communityName: 'Saturday crew', hasCommunity: true, serverId: 'a', ...change }) as HostStatus;
	expect(ownPlaceShut(kept, host(), THERE)).toBeNull();
	rememberSharedAddress(kept, host(), 'http://192.168.1.23:4000');
	expect(ownPlaceShut(kept, host(), THERE)).toBe('closed');
	expect(ownPlaceShut(kept, host({ running: true, ready: true, setupRequired: false }), THERE)).toBe('alone');
	expect(ownPlaceShut(kept, host({ running: true, ready: true, setupRequired: false, sharing: 'lan' }), THERE)).toBeNull();
	expect(ownPlaceShut(kept, host({ running: true, ready: true, setupRequired: false, sharing: 'away' }), THERE)).toBeNull();
	expect(ownPlaceShut(kept, host(), HERE)).toBeNull();
	expect(ownPlaceShut(kept, host({ hasCommunity: false }), THERE)).toBeNull();
	expect(ownPlaceShut(kept, host({ serverId: 'another' }), THERE)).toBeNull();
	rememberSharedAddress(kept, host(), 'https://den.example');
	expect(ownPlaceShut(kept, host({ running: true, ready: true, setupRequired: false }), THERE)).toBeNull();
	expect(ownPlaceShut(kept, host(), THERE)).toBe('closed');
});
