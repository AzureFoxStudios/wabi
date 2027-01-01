/** The strip above the field names the message you answer. It must not say what that message hides. */
import { expect, mock, test } from 'bun:test';
import { registerSvelteServerPlugin } from '../../../../test/svelteServerPlugin';

registerSvelteServerPlugin();
mock.module('$lib/addonInventory', () => ({ hasAddonCapability: async () => false }));
(await import('$lib/i18n')).initI18n();
const { render } = await import('svelte/server');
const { default: EditReplyStatus } = await import('./EditReplyStatus.svelte');

const strip = (message: object, more: object = {}): string => render(EditReplyStatus as never, {
	props: { replyingTo: { id: 'm1', user: 'kai', type: 'text', ...message }, onCancelEdit() {}, onCancelReply() {}, ...more }
} as never).body.split(/<[^>]*>/).join(' ').replace(/\s+/g, ' ').trim();

test('it shows the first words', () => {
	expect(strip({ text: 'Soup at seven?' })).toContain('Soup at seven?');
});

test('a message that is not loaded here: it says that much, and makes nothing up', () => {
	expect(strip({ user: undefined, type: undefined })).toBe('Replying to an earlier message');
	expect(strip({ user: '', text: 'Soup at seven?' })).toContain('Soup at seven?');
});

test('a spoiler stays a spoiler', () => {
	expect(strip({ text: 'The butler did it', isSpoiler: true })).toMatch(/Spoiler$/);
	expect(strip({ text: 'The butler did it', isSpoiler: true })).not.toContain('butler');
	expect(strip({ text: 'The butler did it' }, { roomCovered: true })).not.toContain('butler');
	expect(strip({ text: 'It was ||the butler||' })).toMatch(/It was •••$/);
});

test('a message that is not opened yet does not show its envelope', () => {
	expect(strip({ text: 'wabi-e2ee-v1:{"c":"x"}' })).not.toContain('wabi-e2ee');
});

test('words that go out under a cover: the strip says so, for as long as nothing is being edited', () => {
	const covered = { replyingTo: null, covered: true, onUncover() {} };
	expect(strip({}, covered)).toBe('Spoiler Hidden until clicked');
	expect(strip({ text: 'Soup at seven?' }, { covered: true })).toMatch(/Soup at seven\? Spoiler Hidden until clicked$/);
	expect(strip({}, { ...covered, editingMessage: { id: 'm1' } })).toBe('Editing message Press Escape to cancel');
	expect(strip({}, { ...covered, covered: false })).toBe('');
});
