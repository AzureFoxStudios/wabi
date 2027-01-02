import { afterEach, expect, mock, test } from 'bun:test';
import { get, writable } from 'svelte/store';
import { addMessages } from 'svelte-i18n';
import { RoomNotReachedError, RoomRefusedError } from '$lib/channelMembership';
import { setConfirmMount, type ConfirmDialogProps } from '$lib/confirm';
import { GroupOperationError } from '$lib/groupOperation';
import { initI18n } from '$lib/i18n';
import en from '$lib/i18n/locales/en.json';
import { centerDmChannelId, selectedDmChannelId } from '$lib/layoutStoreStates';
import type { Channel } from '$lib/socket-types';
import { toasts } from '$lib/toast';

const sent: string[] = [];
let answer: { ok: true; queued?: boolean } | { ok: false; error: string; unanswered?: boolean } | Error = { ok: true };
mock.module('$lib/pinDms', () => ({ setPinnedDm: (id: string, pinned: boolean) => sent.push(`${pinned ? 'pin' : 'unpin'} ${id}`) }));
mock.module('$lib/layoutStore', () => ({ layoutStore: { closeRightDm: () => selectedDmChannelId.set(null), closeCenterDm: () => centerDmChannelId.set(null) } }));
mock.module('$lib/socket', () => ({
	users: writable([{ id: 'x', dbUserId: 9, username: 'soup-bot', isBot: true }]), serverMembers: writable([]),
	currentUser: writable({ id: 'me', dbUserId: 1, username: 'mia' }),
	deleteDM: async (id: string) => { sent.push(`delete ${id}`); if (answer instanceof Error) throw answer; return answer; },
	leaveGroup: async (id: string) => { sent.push(`leave ${id}`); if (answer instanceof Error) throw answer; }
}));
/** What the server says when somebody asks to be let into the group. */
let door: Error | null = null;
mock.module('$lib/api/channelAccess', () => ({ ensureChannelMembership: async (id: string) => { sent.push(`ask ${id}`); if (door) throw door; } }));
mock.module('$lib/groupAccess', () => ({ groupMembership: { realm: () => 'home', revoke: (id: string, _revision: null, realm: string) => sent.push(`close ${id} ${realm}`) } }));
const { leaveConversation, leaveRow } = await import('./leaveConversation');
initI18n(); addMessages('en', en);

const kai = { id: 'dm-kai', type: 'dm', name: 'DM with kai', members: ['user-1', 'user-2'] } as unknown as Channel;
const club = { id: 'club', type: 'group', name: 'Garden club', members: ['user-1', 'user-2'] } as unknown as Channel;

/** Answers the next question, and gives back what was asked. */
function say(yes: boolean): ConfirmDialogProps[] {
	const asked: ConfirmDialogProps[] = [];
	setConfirmMount((props) => { asked.push(props); queueMicrotask(() => (yes ? props.onConfirm() : props.onCancel())); return { destroy() {} }; });
	return asked;
}
afterEach(() => { setConfirmMount(null); sent.length = 0; answer = { ok: true }; door = null; toasts.clear(); selectedDmChannelId.set(null); centerDmChannelId.set(null); });

test('nothing goes without a yes, and a chat with a bot says that no copy stays anywhere', async () => {
	const asked = say(false);
	await leaveConversation(kai);
	await leaveConversation({ ...kai, members: ['user-1', 'user-9'] } as Channel);
	await leaveConversation(club);
	expect(sent).toEqual([]);
	expect(asked.map(({ title, variant }) => [title, variant])).toEqual([['Delete this conversation?', 'danger'], ['Delete this conversation?', 'danger'], ['Leave this group?', 'danger']]);
	expect(asked[0].message).toContain('The other person keeps it');
	expect(asked[1].message).toContain('a bot keeps no copy');
	expect(asked[2].message).toContain('Garden club');
});

test('whoever is the last one in a group reads that it ends, and a bot does not count', async () => {
	const asked = say(false);
	for (const members of [['user-1'], ['user-1', 'user-9'], ['user-1', 'user-9', 'user-2'], undefined]) await leaveConversation({ ...club, members } as Channel);
	expect(asked.map(({ message }) => message!.includes('deleted for good'))).toEqual([true, true, false, false]);
	expect(asked.every(({ message }) => message!.includes('Garden club'))).toBe(true);
});

test('a refused one stays where it is and says why', async () => {
	say(true);
	centerDmChannelId.set('dm-kai');
	answer = { ok: false, error: 'You are timed out in this conversation.' };
	await leaveConversation(kai);
	expect(toasts.snapshot().current?.message).toBe('You are timed out in this conversation.');
	expect(get(centerDmChannelId)).toBe('dm-kai');
	toasts.clear();
	answer = new GroupOperationError('CONFLICT', 'Group membership changed.');
	await leaveConversation(club);
	expect(toasts.snapshot().current?.message).toBe('Could not leave the group. You are still a member.');
	// Neither of them lost its pin.
	expect(sent).toEqual(['delete dm-kai', 'leave club']);
});

test('no answer came: nobody is told that it failed, or that they are still in the group', async () => {
	say(true);
	centerDmChannelId.set('dm-kai');
	answer = { ok: false, error: 'Timed out deleting DM', unanswered: true };
	await leaveConversation(kai);
	expect(toasts.snapshot().current?.message).toBe(en.member_ai.unsure);
	for (const code of ['OUTCOME_UNKNOWN', 'PERSISTENCE_ERROR']) {
		toasts.clear();
		answer = new GroupOperationError(code, 'No server confirmation.');
		await leaveConversation(club);
		expect(toasts.snapshot().current?.message).toBe(en.member_ai.unsure);
	}
	expect([sent, get(centerDmChannelId)]).toEqual([['delete dm-kai', 'leave club', 'leave club'], 'dm-kai']);
});

test('a group that was not asked, or not by somebody signed in: nothing was changed', async () => {
	say(true);
	for (const [code, words] of [['OFFLINE', en.bot_keys.not_sent], ['UNAUTHORIZED', en.member_ai.signed_out]]) {
		toasts.clear();
		answer = new GroupOperationError(code, 'Not now.');
		await leaveConversation(club);
		expect(toasts.snapshot().current?.message).toBe(words);
	}
	expect(sent).toEqual(['leave club', 'leave club']);
});

test('somebody who is out of the group already reads that, and it closes here', async () => {
	say(true);
	answer = new GroupOperationError('UNAVAILABLE', 'You no longer have access to this group');
	door = new RoomRefusedError('Conversation membership required', 403);
	await leaveConversation(club);
	expect(toasts.snapshot().current?.message).toBe('You are no longer in this group.');
	expect(sent).toEqual(['leave club', 'ask club', 'close club home', 'unpin club']);
});

test('the server had trouble of its own and says the same: whoever is still in the group keeps it, with its pin', async () => {
	say(true);
	answer = new GroupOperationError('UNAVAILABLE', 'You no longer have access to this group');
	await leaveConversation(club);
	expect(toasts.snapshot().current?.message).toBe('Could not leave the group. You are still a member.');
	// Nobody could say: no answer, something else than an answer, or a no to the sign-in.
	for (const why of [new RoomNotReachedError('Internal server error'), new TypeError('Failed to fetch'), new Error('Server did not confirm channel membership'), new RoomRefusedError('Authentication required', 401)]) {
		toasts.clear();
		door = why;
		await leaveConversation(club);
		expect(toasts.snapshot().current?.message).toBe(en.member_ai.unsure);
	}
	expect(sent).toEqual(Array.from({ length: 5 }, () => ['leave club', 'ask club']).flat());
});

test('without a connection, on a device that can keep nothing for later, it stays and says that nothing was changed', async () => {
	say(true);
	centerDmChannelId.set('dm-kai');
	answer = new DOMException('The quota has been exceeded.', 'QuotaExceededError');
	await leaveConversation(kai);
	expect(toasts.snapshot().current?.message).toBe(en.bot_keys.not_sent);
	expect([sent, get(centerDmChannelId)]).toEqual([['delete dm-kai'], 'dm-kai']);
});

test('one that went takes its pin along. The views of it wait for the word of the server', async () => {
	say(true);
	centerDmChannelId.set('dm-kai');
	await leaveConversation(kai);
	await leaveConversation(club);
	expect(sent).toEqual(['delete dm-kai', 'unpin dm-kai', 'leave club', 'unpin club']);
	expect(get(centerDmChannelId)).toBe('dm-kai');
});

test('without a connection it closes here, wherever it was open, and no other chat does', async () => {
	say(true);
	answer = { ok: true, queued: true };
	selectedDmChannelId.set('dm-lena');
	centerDmChannelId.set('dm-kai');
	await leaveConversation(kai);
	expect([get(selectedDmChannelId), get(centerDmChannelId)]).toEqual(['dm-lena', null]);
	// It is still in the list, so that has to be said.
	expect(toasts.snapshot().current?.message).toBe(en.dm.delete_waits);
});

test('the row says what it does to this chat', () => {
	const words = (key: string) => key;
	expect([kai, club].map((chat) => leaveRow(chat, words))).toMatchObject([
		{ id: 'remove', label: 'dm.delete_confirm', icon: 'trash', danger: true },
		{ id: 'remove', label: 'dm.leave_group_confirm', icon: 'logout', danger: true }
	]);
});
