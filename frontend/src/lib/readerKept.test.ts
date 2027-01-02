import { beforeEach, expect, mock, test } from 'bun:test';
import type { KeepReason } from '$lib/privacy/contentEgress';

let room: KeepReason | null = null;
const asked: unknown[][] = [];
mock.module('$lib/dm/dmE2eeState', () => ({ roomContentKeepReason: (...args: unknown[]) => (asked.push(args), room) }));
const { keptNow } = await import('./readerKept');
const channels = [{ id: 'dm_1', type: 'dm' as const }];
beforeEach(() => { room = null; asked.length = 0; });

test('what was encrypted once stays on the device, whatever the room says now', () => {
	for (const reason of ['encrypted-message', 'experimental-encryption'] as const) expect(keptNow({ reason, roomId: 'dm_1' }, channels)).toBe(reason);
	expect(asked).toEqual([]);
});
test('the other reasons are over when the room says so', () => {
	for (const reason of ['checking', 'status-unavailable', 'encryption-pending'] as const) {
		room = null;
		expect(keptNow({ reason, roomId: 'dm_1' }, channels, 3)).toBeNull();
		room = 'experimental-encryption';
		expect(keptNow({ reason, roomId: 'dm_1' }, channels, 4)).toBe('experimental-encryption');
	}
	expect(asked[0]).toEqual(['dm_1', 'dm', 3]);
});
test('a room that is gone cannot be asked, so the old reason stands', () => {
	expect(keptNow({ reason: 'checking', roomId: 'ch_9' }, channels)).toBe('checking');
	expect(keptNow({ reason: 'encryption-pending', roomId: '' }, [])).toBe('encryption-pending');
	expect(keptNow(null, channels)).toBeNull();
});
