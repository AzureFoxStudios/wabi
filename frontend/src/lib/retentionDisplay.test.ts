import { expect, test } from 'bun:test';
import { currentRetentionFromPrivacy, explicitRetentionUpdate, keepsMessages, roomRetention } from './retentionDisplay';

test('uses the actual short room policy instead of a missing snapshot fallback', () => {
    expect(currentRetentionFromPrivacy({ channelId: 'room', retention: '30s' }, 'room')).toBe('30s');
    expect(currentRetentionFromPrivacy({ channelId: 'room', retention: '1d' }, 'room')).toBe('24h');
});
test('refuses a different room or corrupt/absent policy without inventing a default', () => {
    for (const value of [null, {}, [], { channelId: 'other', retention: '30s' }, { channelId: 'room', retention: '0s' }, { channelId: 'room', retention: '366d' }]) {
        expect(currentRetentionFromPrivacy(value, 'room')).toBeNull();
    }
});
test('preserves live, forever and bounded custom policies distinctly', () => {
    for (const retention of ['live', 'forever', '2d']) expect(currentRetentionFromPrivacy({ channelId: 'room', retention }, 'room')).toBe(retention);
});
test('an unrelated settings save has no retention write', () => {
    expect(explicitRetentionUpdate(undefined)).toEqual({});
    expect(Object.hasOwn(explicitRetentionUpdate(undefined), 'autoDeleteAfter')).toBe(false);
    expect(explicitRetentionUpdate(null)).toEqual({ autoDeleteAfter: null });
    expect(explicitRetentionUpdate('30s')).toEqual({ autoDeleteAfter: '30s' });
    expect(explicitRetentionUpdate('live')).toEqual({ autoDeleteAfter: 'live' });
});
test('a room row says forever with null or the word, and a missing time stays unknown', () => {
    for (const autoDeleteAfter of [null, 'forever']) expect(roomRetention({ autoDeleteAfter })).toBe('forever');
    for (const autoDeleteAfter of ['live', '24h', '7d', '2d']) expect(roomRetention({ autoDeleteAfter })).toBe(autoDeleteAfter);
    expect(roomRetention({ autoDeleteAfter: '1d' })).toBe('24h');
    for (const room of [undefined, null, {}, { autoDeleteAfter: undefined }, { autoDeleteAfter: '' }, { autoDeleteAfter: 0 }]) expect(roomRetention(room)).toBeNull();
    // Where nobody knows, it may be a live room.
    for (const autoDeleteAfter of [null, 'forever', '24h', '2d']) expect(keepsMessages({ autoDeleteAfter })).toBe(true);
    for (const room of [{ autoDeleteAfter: 'live' }, {}, undefined]) expect(keepsMessages(room)).toBe(false);
});
