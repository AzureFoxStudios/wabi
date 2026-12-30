import { expect, mock, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import type { Message } from './socket-types';

// What becomes of it on the way is in test/message-store-e2ee-boundary.fixture.test.ts.
mock.module('./messageStore', () => ({ sendMessage: async () => ({ ok: true, clientMessageId: 'c' }) }));
const { forwardedContent } = await import('./forwardMessage');

const said = (fields: Partial<Message>): Message => ({ id: 'msg_1', user: 'Mira', userId: 'user-1', text: '', type: 'text', timestamp: 1, ...fields } as Message);

test('a forwarded message takes its content along, and nothing of where it was', () => {
	const entities = [{ type: 'post', offset: 0, length: 4 }] as unknown as Message['entities'];
	expect(forwardedContent(said({
		text: ':soup:', type: 'emoji', emojiUrl: '/uploads/soup.webp', emojiName: 'soup', isSpoiler: true, entities,
		clientMessageId: 'optimistic:general:1:a', replyTo: 'msg_0', encrypted: true, iv: 'x', isPinned: true, isEdited: true, reactions: { soup: ['user-2'] }, deliveryState: 'failed'
	}))).toEqual({ text: ':soup:', type: 'emoji', options: { emojiUrl: '/uploads/soup.webp', emojiName: 'soup', isSpoiler: true, entities } });
});

test('every file goes along with its small copy, without the key it was sealed with', () => {
	const file = { fileUrl: '/uploads/a.png', fileName: 'a.png', fileSize: 3 };
	const smallCopy = { width: 10, height: 10 } as unknown as Message['smallCopy'];
	const attachmentEncryption = { key: 'k' } as unknown as Message['attachmentEncryption'];
	expect(forwardedContent(said({ text: 'two', type: 'file', ...file, files: [file, { ...file, attachmentEncryption }], smallCopy, attachmentEncryption })))
		.toEqual({ text: 'two', type: 'file', options: { ...file, files: [file, file], smallCopy } });
});

test('a note about roles is forwarded as the words it shows', () => {
	expect(forwardedContent(said({ text: 'Pick your role', type: 'role_gate' })).type).toBe('text');
});

// It once wrote into the waiting queue and onto the line by itself, past everything that seals, numbers and follows a message.
test('the dialog sends the way every other message is sent', () => {
	const dialog = readFileSync(new URL('./components/ForwardDialog.svelte', import.meta.url), 'utf8');
	expect(dialog).not.toMatch(/enqueue\(|\.emit\(/);
});
