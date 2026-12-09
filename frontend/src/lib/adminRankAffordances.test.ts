import { test, expect } from 'bun:test';
import { canOfferUploadRevoke, serviceRoleServicesLocked } from './adminRankAffordances';

const owner = { dbUserId: 1, highestRole: 'owner' };
const admin = { dbUserId: 4, highestRole: 'admin' };
const file = (uploaderId: number | null, channelId: string | null = 'general') => ({ uploaderId, channelId });

test('the owner is offered revoke on every upload', () => {
	expect(canOfferUploadRevoke(owner, file(null), undefined)).toBe(true);
	expect(canOfferUploadRevoke(owner, file(4, 'dm-1-4'), 'admin')).toBe(true);
});

test('an admin is offered revoke only where the server would allow it', () => {
	expect(canOfferUploadRevoke(admin, file(7), 'member')).toBe(true);
	expect(canOfferUploadRevoke(admin, file(7), undefined)).toBe(true); // unknown reads as a member
	expect(canOfferUploadRevoke(admin, file(4, 'dm-4-7'), 'admin')).toBe(true); // own file, even in a DM
	expect(canOfferUploadRevoke(admin, file(null), undefined)).toBe(false); // no recorded uploader
	expect(canOfferUploadRevoke(admin, file(1), 'owner')).toBe(false);
	expect(canOfferUploadRevoke(admin, file(6), 'admin')).toBe(false); // peer admin
	expect(canOfferUploadRevoke(admin, file(7, 'dm-1-7'), 'member')).toBe(false);
	expect(canOfferUploadRevoke(admin, file(7, 'group-abc'), 'member')).toBe(false);
	expect(canOfferUploadRevoke(null, file(7), 'member')).toBe(false);
});

test('only the owner may change the services of the built-in owner and admin roles', () => {
	for (const id of ['builtin:owner', 'builtin:admin']) {
		expect(serviceRoleServicesLocked(id, 'admin')).toBe(true);
		expect(serviceRoleServicesLocked(id, 'owner')).toBe(false);
	}
	expect(serviceRoleServicesLocked('builtin:moderator', 'admin')).toBe(false);
	expect(serviceRoleServicesLocked('custom-1', 'admin')).toBe(false);
});
