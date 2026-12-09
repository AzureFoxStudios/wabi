import { test, expect } from 'bun:test';
import { buildForumAuthorLookup, canManageForumPost } from './forumIdentity';
import type { User } from './socket-types';
const member = (dbUserId:number, username:string, highestRole='member') => ({dbUserId,username,highestRole,isRegistered:true} as User);
test('offline authors remain available and self identity wins presence races', () => {
 const map=buildForumAuthorLookup([member(2,'Owner')],[member(3,'Online')],member(2,'Updated owner'));
 expect(map.get(2)?.username).toBe('Updated owner'); expect(map.get(3)?.username).toBe('Online'); expect(map.has(99)).toBe(false);
});
test('post actions follow ownership and staff roles', () => {
 expect(canManageForumPost(member(2,'Author'),2)).toBe(true);
 expect(canManageForumPost(member(3,'Other'),2)).toBe(false);
 expect(canManageForumPost(member(3,'Staff','moderator'),2)).toBe(true);
 expect(canManageForumPost(null,2)).toBe(false);
 expect(canManageForumPost({...member(2,'Guest','owner'),isRegistered:false},2)).toBe(false);
});
test('staff manage only posts by a strictly lower rank, as the server checks', () => {
 const mod = member(3,'Mod','moderator'), admin = member(4,'Admin','admin'), owner = member(1,'Owner','owner');
 expect(canManageForumPost(mod,2,'member')).toBe(true);
 expect(canManageForumPost(mod,2,undefined)).toBe(true); // unknown author reads as a member
 expect(canManageForumPost(mod,5,'moderator')).toBe(false); // peer
 expect(canManageForumPost(mod,4,'admin')).toBe(false);
 expect(canManageForumPost(mod,1,'owner')).toBe(false);
 expect(canManageForumPost(admin,5,'moderator')).toBe(true);
 expect(canManageForumPost(admin,6,'admin')).toBe(false); // peer admin
 expect(canManageForumPost(admin,1,'owner')).toBe(false);
 expect(canManageForumPost(owner,4,'admin')).toBe(true);
 expect(canManageForumPost(mod,3,'moderator')).toBe(true); // own post
 expect(canManageForumPost(member(7,'Member'),2,'member')).toBe(false);
});
test('with the admins-on-admins switch an admin also deletes a different admin\'s post, and nothing more', () => {
 const mod = member(3,'Mod','moderator'), admin = member(4,'Admin','admin'), owner = member(1,'Owner','owner');
 expect(canManageForumPost(admin,6,'admin',true)).toBe(true);
 expect(canManageForumPost(admin,6,'admin',false)).toBe(false);
 expect(canManageForumPost(admin,1,'owner',true)).toBe(false);
 expect(canManageForumPost(mod,5,'moderator',true)).toBe(false);
 expect(canManageForumPost(mod,4,'admin',true)).toBe(false);
 expect(canManageForumPost(owner,4,'admin',true)).toBe(true);
 expect(canManageForumPost({...admin,isRegistered:false},6,'admin',true)).toBe(false);
});
