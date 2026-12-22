import { describe, expect, test } from 'bun:test';
import { accessPolicyUpdateRefreshesRooms } from './channelAccessEvents';

describe('accessPolicyUpdateRefreshesRooms', () => {
	const self = 7;
	test('news that names nothing refreshes the room list', () => {
		expect(accessPolicyUpdateRefreshesRooms({}, self)).toBe(true);
		expect(accessPolicyUpdateRefreshesRooms(undefined, self)).toBe(true);
	});
	test('a changed room or role list refreshes', () => {
		expect(accessPolicyUpdateRefreshesRooms({ channelId: 'ch_1' }, self)).toBe(true);
		expect(accessPolicyUpdateRefreshesRooms({ communityRolesRevision: 3 }, self)).toBe(true);
	});
	test('own roles refresh, those of others do not', () => {
		expect(accessPolicyUpdateRefreshesRooms({ roleChangedUserId: self }, self)).toBe(true);
		expect(accessPolicyUpdateRefreshesRooms({ roleChangedUserId: 8 }, self)).toBe(false);
		expect(accessPolicyUpdateRefreshesRooms({ roleChangedUserId: 5 }, undefined)).toBe(true);
	});
	test('a role reaction does not refresh', () => {
		expect(accessPolicyUpdateRefreshesRooms({ reactionRolesMessageId: 'm' }, self)).toBe(false);
	});
	test('the socket handler asks this function', async () => {
		const core = await Bun.file(new URL('./socketConnectionCore.ts', import.meta.url)).text();
		const handler = core.slice(core.indexOf("on('channel-access-policy-updated'"), core.indexOf("on('reaction-role-changed'"));
		expect(handler).toContain('accessPolicyUpdateRefreshesRooms(payload, get(currentUser)?.dbUserId)');
		expect(handler).toContain('refreshAccessibleChannels()');
	});
});
