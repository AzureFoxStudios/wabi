import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { registerSvelteServerPlugin } from '../../test/svelteServerPlugin';
import { canReactToMessages } from './messagePermissions';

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
