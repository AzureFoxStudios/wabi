import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { registerSvelteServerPlugin } from '../../test/svelteServerPlugin';
import { canPinMessage, canReactToMessages, canVoteOnPosts } from './messagePermissions';

registerSvelteServerPlugin();
(await import('./i18n')).initI18n();
const { render } = await import('svelte/server');
const { default: MessageItemActions } = await import('./components/message/MessageItemActions.svelte');
const { default: MessageReactions } = await import('./components/message/MessageReactions.svelte');

const noop = () => {};
const message = { id: 'm-1', user: 'iris', userId: 'user-2', timestamp: 1, type: 'text', text: 'hi', reactions: { '👍': ['user-2', 'user-3'] } };
const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');

describe('guests cannot react', () => {
	test('only a guest is refused; a person not known yet is not', () => {
		expect(canReactToMessages({ isRegistered: false })).toBe(false);
		expect(canReactToMessages({ isRegistered: true })).toBe(true);
		expect(canReactToMessages({})).toBe(true);
		expect(canReactToMessages(null)).toBe(true);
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

	test('the message menu and every handler ask the same rule', () => {
		const list = read('./components/MessageList.svelte');
		expect(list).toContain('$: canReact = canReactToMessages($currentUser);');
		expect(list).toContain('handleAddReaction={canReact ? handleAddReaction : undefined}');
		expect(list).toMatch(/function toggleReaction\([^)]*\) \{\s*if \(!canReact\) return;/);
		expect(list).toMatch(/function openReactionPicker\([^)]*\) \{\s*if \(!canReact\) return;/);
	});
});

describe('who may pin a message (group_members_messages.rs, on_toggle_pin)', () => {
	const base = { actorRole: 'admin', ownMessage: false, authorRole: 'member', privateConversation: false, peerSwitch: 'off' as const };

	test('only the owner and admins pin, anywhere', () => {
		for (const actorRole of ['member', 'mod', 'guest']) {
			for (const privateConversation of [false, true]) {
				expect(canPinMessage({ ...base, actorRole, privateConversation })).toBe(false);
				expect(canPinMessage({ ...base, actorRole, privateConversation, ownMessage: true })).toBe(false);
			}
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

	test('in a DM or group the rank rule does not apply', () => {
		expect(canPinMessage({ ...base, authorRole: 'owner', privateConversation: true })).toBe(true);
		expect(canPinMessage({ ...base, authorRole: 'admin', privateConversation: true })).toBe(true);
	});

	test('what the client cannot know is offered', () => {
		expect(canPinMessage({ ...base, actorRole: undefined })).toBe(true);
		expect(canPinMessage({ ...base, authorRole: undefined })).toBe(true);
		expect(canPinMessage({ ...base, authorRole: 'admin', peerSwitch: 'unknown' })).toBe(true);
	});

	test('every pin and unpin control asks the rule', () => {
		const list = read('./components/MessageList.svelte');
		expect(list).toContain('canPin={$canPinIn(activeChannelId, message)}');
		expect(list).toContain('handlePin={contextMenuMessage && $canPinIn(activeChannelId, contextMenuMessage) ? handlePin : undefined}');
		expect(read('./components/chat/ChatHeader.svelte')).toContain('{#if $canPinIn(channelId, message)}');
		expect(read('./components/PinnedMessagesModal.svelte')).toContain('{#if $canPinIn(channelId, message)}');
		expect(read('./components/PinnedMessages.svelte')).toContain('{#if $canPinIn($currentChannel, message)}');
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

	test('a guest sees the score without vote buttons, on the first post and on replies', () => {
		const channel = read('./components/ForumChannel.svelte');
		const reply = read('./components/ForumReply.svelte');
		expect(channel).toContain('$: votesOffered = canVoteOnPosts($currentUser);');
		expect(channel).toContain('{votesOffered}');
		expect(channel).toMatch(/async function handleVote[^\n]*\n\t\tif \(!votesOffered \|\|/);
		for (const source of [channel, reply]) {
			expect(source).toMatch(/\{#if votesOffered\}\s*<div class="forum-vote"/);
			expect(source).toMatch(/\{:else\}\s*<p class="forum-score">\{\$_\('forum\.score'/);
		}
	});
});
