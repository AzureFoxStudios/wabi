import { describe, test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { canOfferUploadRevoke, removeWithPrivateChatConfirm, rolesOfferedTo, serviceRoleServicesLocked } from './adminRankAffordances';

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

type Answer = { status: number; body: unknown };
const confirmAnswer: Answer = { status: 409, body: { code: 'confirm_private_chat_removal', conversationId: 'group-abc', conversationName: 'secret group' } };
function fakeSend(answers: Answer[]) {
	const sent: (string | undefined)[] = [];
	const send = async (confirmId?: string) => { sent.push(confirmId); return answers[sent.length - 1] ?? { status: 500, body: {} }; };
	return { sent, send };
}
function fakeAsk(answer: boolean) {
	const asked: string[] = [];
	return { asked, ask: async (name: string) => { asked.push(name); return answer; } };
}

test('a private chat removal is resent once with the chat id after the owner accepts', async () => {
	const { sent, send } = fakeSend([confirmAnswer, { status: 200, body: { ok: true } }]);
	const { asked, ask } = fakeAsk(true);
	expect(await removeWithPrivateChatConfirm(send, ask)).toBe('done');
	expect(sent).toEqual([undefined, 'group-abc']);
	expect(asked).toEqual(['secret group']);
});

test('declining the private chat confirm sends nothing more', async () => {
	const { sent, send } = fakeSend([confirmAnswer, { status: 200, body: {} }]);
	const { asked, ask } = fakeAsk(false);
	expect(await removeWithPrivateChatConfirm(send, ask)).toBe('declined');
	expect(sent).toEqual([undefined]);
	expect(asked).toEqual(['secret group']);
});

test('other refusals come back unchanged without asking', async () => {
	const others: Answer[] = [
		{ status: 403, body: { error: 'Forbidden' } },
		{ status: 409, body: { code: 'something_else', conversationId: 'dm-1-2', conversationName: 'x' } },
		{ status: 409, body: { code: 'confirm_private_chat_removal', conversationName: 'x' } },
		{ status: 409, body: { code: 'confirm_private_chat_removal', conversationId: 'dm-1-2' } },
	];
	for (const answer of others) {
		const { sent, send } = fakeSend([answer, { status: 200, body: {} }]);
		const { asked, ask } = fakeAsk(true);
		expect(await removeWithPrivateChatConfirm(send, ask)).toEqual(answer);
		expect(sent).toEqual([undefined]);
		expect(asked).toEqual([]);
	}
});

test('a removal that succeeds first time sends once', async () => {
	const { sent, send } = fakeSend([{ status: 200, body: { ok: true } }]);
	const { asked, ask } = fakeAsk(true);
	expect(await removeWithPrivateChatConfirm(send, ask)).toBe('done');
	expect(sent).toEqual([undefined]);
	expect(asked).toEqual([]);
});

test('the storage center asks by chat name and every locale has the question', () => {
	const source = readFileSync(new URL('./components/admin/StorageCenter.svelte', import.meta.url), 'utf8');
	expect(source).toContain('removeWithPrivateChatConfirm');
	expect(source).toMatch(/import \{[^}]*removeWithPrivateChatConfirm[^}]*\} from '\$lib\/adminRankAffordances'/);
	expect(source).toContain('confirmConversationId');
	expect(source).toContain("storage_center.confirm_private_chat");
	const text = (lang: string) => JSON.parse(readFileSync(new URL(`./i18n/locales/${lang}.json`, import.meta.url), 'utf8')).storage_center?.confirm_private_chat;
	const en = text('en');
	expect(typeof en).toBe('string');
	expect(en).toContain('{name}');
	for (const lang of ['es', 'th']) {
		expect(typeof text(lang)).toBe('string');
		expect(text(lang)).toContain('{name}');
		expect(text(lang)).not.toBe(en);
	}
});

describe('controls the server refuses for a bot', () => {
	const roles = ['member', 'mod', 'admin'];
	test('a bot is offered no moderator or admin role; a person is', () => {
		expect(rolesOfferedTo({ isBot: true }, roles)).toEqual(['member']);
		expect(rolesOfferedTo({ isBot: false }, roles)).toEqual(roles);
		expect(rolesOfferedTo({}, roles)).toEqual(roles);
		// Named roles below staff stay available to a bot, as the server allows.
		expect(rolesOfferedTo({ isBot: true }, ['developer', 'artist', 'Moderator', 'Admin'])).toEqual(['developer', 'artist']);
	});

	test('the People list and the profile card use it, and neither resets a bot’s password', () => {
		const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
		const list = read('./components/admin/AdminUserList.svelte');
		expect(list).toContain('{@const offeredRoles = rolesOfferedTo(user, manageableUserRoleOptions)}');
		expect(list).toContain('{#each offeredRoles as roleName (roleName)}');
		expect(read('./components/UserPopoutImpl.svelte')).toContain('rolesOfferedTo(liveUser ?? user, ');
		expect(read('./components/AdminWorkspace.svelte')).toMatch(/function canResetTargetPassword[\s\S]{0,400}?latest\.isBot === true\) return false;/);
	});
});
