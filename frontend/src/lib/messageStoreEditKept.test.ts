/**
 * Editing an older plaintext message in a room that now encrypts: the optimistic row carries the
 * encryption flags as soon as the edit is encrypted, so its new text is kept on the device
 * (privacy/contentEgress.ts) before the server's echo arrives.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { get, writable } from 'svelte/store';

const emitted: Array<{ event: string; payload: any }> = [];
const socket = { id: 's', connected: true, emit(event: string, payload: any) { emitted.push({ event, payload }); } };
let encryptResult: null | { wireText: string; epoch: number } = null;

mock.module('$app/environment', () => ({ browser: false, dev: false, building: false }));
mock.module('./socketConnection', () => ({ getSocket: () => socket, connected: writable(true) }));
mock.module('$lib/wabidb', () => ({ getWabiDB: () => null }));
const toasts: string[] = [];
mock.module('./toast', () => ({ showToast: (text: string) => { toasts.push(text); } }));
mock.module('./e2ee', () => ({
	E2EE_MESSAGE_PREFIX: 'wabi-e2ee-v1:',
	encryptMessageForChannel: async () => encryptResult,
	prepareIncomingE2eeMessage: async (_channelId: string, message: any) => message
}));
const channels = writable<any[]>([]);
mock.module('./channelStore', () => ({ channels }));

const { editMessage, channelMessages, rejectPendingEdit, settlePendingEdit } = await import('./messageStore');
const { contentStaysOnDevice } = await import('./privacy/contentEgress');
const base = { user: 'me', userId: 'user-1', timestamp: 1, type: 'text' };

beforeEach(() => {
	emitted.length = 0;
	encryptResult = null;
});

describe('editMessage and kept content', () => {
	test('an encrypted edit of an older plaintext row flags the row', async () => {
		channels.set([{ id: 'dm-1', type: 'dm' }]);
		channelMessages.set({ 'dm-1': [{ ...base, id: 'm3', text: 'old plaintext' } as any] });
		encryptResult = { wireText: 'wabi-e2ee-v1:{"v":1}', epoch: 3 };
		await editMessage('dm-1', 'm3', 'new secret https://example.org/s');
		const row = get(channelMessages)['dm-1'][0] as any;
		expect(row.text).toBe('new secret https://example.org/s');
		expect(row.e2ee).toBe(true);
		expect(contentStaysOnDevice(row, false)).toBe(true);
		expect(emitted.at(-1)?.payload.newText.startsWith('wabi-e2ee-v1:')).toBe(true);
	});

	test('a plaintext edit (room not encrypting) leaves the row unflagged', async () => {
		channels.set([{ id: 'dm-2', type: 'dm' }]);
		channelMessages.set({ 'dm-2': [{ ...base, id: 'm4', text: 'old' } as any] });
		await editMessage('dm-2', 'm4', 'new');
		const row = get(channelMessages)['dm-2'][0] as any;
		expect(row.text).toBe('new');
		expect(row.e2ee).toBeUndefined();
	});

	test('a shared channel edit is unchanged', async () => {
		channels.set([{ id: 'general', type: 'text' }]);
		channelMessages.set({ general: [{ ...base, id: 'm5', text: 'old' } as any] });
		await editMessage('general', 'm5', 'new');
		expect((get(channelMessages).general[0] as any).text).toBe('new');
		expect(emitted.at(-1)?.payload.newText).toBe('new');
	});
});

describe('a refused edit', () => {
	test('restores the previous text and shows the server reason', async () => {
		channels.set([{ id: 'general', type: 'text' }]);
		channelMessages.set({ general: [{ ...base, id: 'm9', text: 'hello' } as any] });
		await editMessage('general', 'm9', 'hello badword');
		expect((get(channelMessages).general[0] as any).text).toBe('hello badword');
		expect(emitted.at(-1)?.event).toBe('edit-message');

		// The server answered edit-error { messageId, code: 'safety_warning', error }.
		rejectPendingEdit('m9', 'Warning: that word is not allowed here');

		const row = get(channelMessages).general[0] as any;
		expect(row.text).toBe('hello');
		expect(row.isEdited).toBeFalsy();
		expect(toasts.at(-1)).toContain('not allowed');
	});

	test('two quick edits refused restore the text the server still holds', async () => {
		channels.set([{ id: 'general', type: 'text' }]);
		channelMessages.set({ general: [{ ...base, id: 'm11', text: 'first', isEdited: true } as any] });
		await editMessage('general', 'm11', 'second');
		await editMessage('general', 'm11', 'third');
		rejectPendingEdit('m11', 'muted');
		const row = get(channelMessages).general[0] as any;
		expect(row.text).toBe('first');
		expect(row.isEdited).toBe(true);
	});

	test('an unknown or already settled id changes nothing', async () => {
		channels.set([{ id: 'general', type: 'text' }]);
		channelMessages.set({ general: [{ ...base, id: 'm10', text: 'kept' } as any] });
		const before = toasts.length;
		rejectPendingEdit('m10', 'x');
		expect((get(channelMessages).general[0] as any).text).toBe('kept');

		await editMessage('general', 'm10', 'accepted');
		settlePendingEdit('m10');
		rejectPendingEdit('m10', 'x');
		expect((get(channelMessages).general[0] as any).text).toBe('accepted');
		expect(toasts.length).toBe(before);
	});
});

describe('a refused delete', () => {
	test('puts the row back where it was and shows the server reason', async () => {
		const { deleteMessage, rejectPendingDelete } = await import('./messageStore');
		channelMessages.set({ general: [
			{ ...base, id: 'd1', text: 'before' } as any,
			{ ...base, id: 'd2', text: 'keep me' } as any,
			{ ...base, id: 'd3', text: 'after' } as any
		] });
		await deleteMessage('general', 'd2');
		expect(get(channelMessages).general.map((m: any) => m.id)).toEqual(['d1', 'd3']);
		expect(emitted.at(-1)?.event).toBe('delete-message');

		// The server answered delete-error { messageId, error }.
		rejectPendingDelete('d2', "Cannot delete others' messages");

		expect(get(channelMessages).general.map((m: any) => m.id)).toEqual(['d1', 'd2', 'd3']);
		expect((get(channelMessages).general[1] as any).text).toBe('keep me');
		expect(toasts.at(-1)).toContain('Cannot delete');
	});

	test('an accepted delete is not brought back by a later error', async () => {
		const { deleteMessage, rejectPendingDelete, settlePendingDelete } = await import('./messageStore');
		channelMessages.set({ general: [{ ...base, id: 'd4', text: 'gone' } as any] });
		const before = toasts.length;
		await deleteMessage('general', 'd4');
		settlePendingDelete('d4');
		rejectPendingDelete('d4', 'x');
		expect(get(channelMessages).general.length).toBe(0);
		expect(toasts.length).toBe(before);
	});
});
