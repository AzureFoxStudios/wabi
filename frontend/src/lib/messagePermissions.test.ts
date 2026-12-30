import { describe, expect, test } from 'bun:test';
import { registerSvelteServerPlugin } from '../../test/svelteServerPlugin';
import { canLinkRolesToReactions, canPinMessage, canReactToMessages, canVoteOnPosts } from './messagePermissions';

registerSvelteServerPlugin();
(await import('./i18n')).initI18n();
const { render } = await import('svelte/server');
const { default: MessageItemActions } = await import('./components/message/MessageItemActions.svelte');
const { default: MessageReactions } = await import('./components/message/MessageReactions.svelte');

const noop = () => {};
const message = { id: 'm-1', user: 'iris', userId: 'user-2', timestamp: 1, type: 'text', text: 'hi', reactions: { '👍': ['user-2', 'user-3'] } };

describe('guests cannot react', () => {
	test('only a guest is refused; a person not known yet is not', () => {
		expect(canReactToMessages({ isRegistered: false })).toBe(false);
		expect(canReactToMessages({ isRegistered: true })).toBe(true);
		expect(canReactToMessages({})).toBe(true);
		expect(canReactToMessages(null)).toBe(true);
	});

	test('nobody reacts in a live room: the server would keep it after the message is gone', () => {
		expect(canReactToMessages({ isRegistered: true }, { autoDeleteAfter: 'live' })).toBe(false);
		for (const autoDeleteAfter of [undefined, null, '7d']) expect(canReactToMessages({ isRegistered: true }, { autoDeleteAfter })).toBe(true);
	});

	test('and so nobody ties roles to reactions there, in a private chat or a group', () => {
		for (const highestRole of ['owner', 'Admin']) {
			expect(canLinkRolesToReactions({ highestRole }, { type: 'text', autoDeleteAfter: '7d' })).toBe(true);
			expect(canLinkRolesToReactions({ highestRole }, { type: 'text', autoDeleteAfter: 'live' })).toBe(false);
			for (const type of ['dm', 'group']) expect(canLinkRolesToReactions({ highestRole }, { type })).toBe(false);
		}
		for (const user of [{ highestRole: 'moderator' }, {}, null]) expect(canLinkRolesToReactions(user, { type: 'text' })).toBe(false);
	});

	const actions = (canReact: boolean) => render(MessageItemActions as any, { props: {
		message, ownMessage: false, quickReactionEmojis: [{ id: 'heart', name: 'heart', url: '/heart.png' }], mobileActionsMessageId: null,
		displayEnhancementSettingsStore: {}, canReact, onReply: noop, onQuickMention: noop, onContextMenu: noop,
		onOpenReactionPicker: noop, onQuickReact: noop, onHandleUtilityPinToggle: noop, onHandleUtilityEdit: noop
	} }).body;

	test('the hover and long-press toolbar has no quick reactions and no Add reaction', () => {
		expect(actions(true)).toContain('Add reaction');
		expect(actions(true)).toContain('Quick react: heart');
		expect(actions(false)).not.toContain('Add reaction');
		expect(actions(false)).not.toContain('Quick react');
		expect(actions(false)).toContain('Reply');
	});

	const chips = (canReact: boolean) => render(MessageReactions as any, { props: {
		message, users: [], emojis: [], currentUser: undefined, canReact, onToggleReaction: noop
	} }).body;

	test('reactions already there stay visible with their count, but are not buttons', () => {
		expect(chips(true)).toMatch(/<button[^>]*class="[^"]*reaction-btn/);
		const guest = chips(false);
		expect(guest).toContain('👍');
		expect(guest).toContain('>2</span>');
		expect(guest).not.toContain('<button');
		expect(guest).not.toContain('aria-pressed');
		expect(guest).toMatch(/<span[^>]*role="img"[^>]*aria-label="/);
	});
});

describe('who may pin a message (group_members_messages.rs, on_toggle_pin)', () => {
	const base = { actorRole: 'admin', ownMessage: false, authorRole: 'member', privateConversation: false, peerSwitch: 'off' as const };

	test('in a community channel only the owner and admins pin', () => {
		for (const actorRole of ['member', 'mod', 'guest']) {
			expect(canPinMessage({ ...base, actorRole })).toBe(false);
			expect(canPinMessage({ ...base, actorRole, ownMessage: true })).toBe(false);
		}
	});

	test('in a DM or group everyone pins anyone’s message', () => {
		for (const actorRole of ['member', 'mod', 'admin', 'owner']) {
			for (const authorRole of ['owner', 'admin', 'member', undefined]) expect(canPinMessage({ ...base, actorRole, authorRole, privateConversation: true })).toBe(true);
		}
	});

	test('the owner pins anyone’s message', () => {
		for (const authorRole of ['owner', 'admin', 'mod', 'member', undefined]) expect(canPinMessage({ ...base, actorRole: 'owner', authorRole })).toBe(true);
	});

	test('an admin pins their own, and those of people they strictly outrank', () => {
		expect(canPinMessage({ ...base, ownMessage: true, authorRole: 'admin' })).toBe(true);
		for (const authorRole of ['mod', 'member', 'guest']) expect(canPinMessage({ ...base, authorRole })).toBe(true);
		expect(canPinMessage({ ...base, authorRole: 'admin' })).toBe(false);
		expect(canPinMessage({ ...base, authorRole: 'owner' })).toBe(false);
	});

	test('the owner’s switch lets an admin pin another admin’s, never the owner’s', () => {
		expect(canPinMessage({ ...base, authorRole: 'admin', peerSwitch: 'on' })).toBe(true);
		expect(canPinMessage({ ...base, authorRole: 'owner', peerSwitch: 'on' })).toBe(false);
		expect(canPinMessage({ ...base, actorRole: 'mod', authorRole: 'mod', peerSwitch: 'on' })).toBe(false);
	});

	test('what the client cannot know is offered', () => {
		expect(canPinMessage({ ...base, actorRole: undefined })).toBe(true);
		expect(canPinMessage({ ...base, authorRole: undefined })).toBe(true);
		expect(canPinMessage({ ...base, authorRole: 'admin', peerSwitch: 'unknown' })).toBe(true);
	});

	test('every pin and unpin control asks the rule', () => {
		const actions = render(MessageItemActions as any, { props: {
			message, ownMessage: false, quickReactionEmojis: [], mobileActionsMessageId: null, canPin: false,
			displayEnhancementSettingsStore: { messageUtilitiesEnabled: true }, onReply: noop, onQuickMention: noop, onContextMenu: noop,
			onOpenReactionPicker: noop, onQuickReact: noop, onHandleUtilityPinToggle: noop, onHandleUtilityEdit: noop
		} }).body;
		expect(actions).not.toContain('Pin message');
	});
});

describe('guests cannot vote on forum posts', () => {
	test('only a guest is refused', () => {
		expect(canVoteOnPosts({ isRegistered: false })).toBe(false);
		expect(canVoteOnPosts({ isRegistered: true })).toBe(true);
		expect(canVoteOnPosts(null)).toBe(true);
	});
});
