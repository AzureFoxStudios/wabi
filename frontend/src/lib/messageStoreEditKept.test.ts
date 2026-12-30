/**
 * Editing an older plaintext message in a room that now encrypts: the optimistic row carries the
 * encryption flags as soon as the edit is encrypted, so its new text is kept on the device
 * (privacy/contentEgress.ts) before the server's echo arrives.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { get, writable } from 'svelte/store';
import { addMessages } from 'svelte-i18n';
import en from './i18n/locales/en.json';

const emitted: Array<{ event: string; payload: any }> = [];
const socket = { id: 's', connected: true, emit(event: string, payload: any) { emitted.push({ event, payload }); } };
let encryptResult: null | { wireText: string; epoch: number } = null;
const sealed: Array<{ text: string; type: string; options: Record<string, unknown> }> = [];

mock.module('$app/environment', () => ({ browser: false, dev: false, building: false }));
let line = true;
const online = writable(true);
mock.module('./socketConnection', () => ({ getSocket: () => (line ? socket : null), connected: online }));
let keepForLater: null | ((...what: unknown[]) => Promise<string>) = null;
mock.module('$lib/wabidb', () => ({ getWabiDB: () => keepForLater && { enqueue: keepForLater } }));
const toasts: string[] = [];
mock.module('./toast', () => ({ showToast: (text: string) => { toasts.push(text); } }));
mock.module('./e2ee', () => ({
	E2EE_MESSAGE_PREFIX: 'wabi-e2ee-v1:',
	encryptMessageForChannel: async (_channelId: string, text: string, type: string, options: Record<string, unknown> = {}) => {
		sealed.push({ text, type, options });
		return encryptResult;
	},
	prepareIncomingE2eeMessage: async (_channelId: string, message: any) => message
}));
const channels = writable<any[]>([]);
mock.module('./channelStore', () => ({ channels }));

const { editMessage, sendMessage, channelMessages, rejectPendingEdit, settlePendingEdit, _updateOptimisticMessage } = await import('./messageStore');
const { contentStaysOnDevice } = await import('./privacy/contentEgress');
const { keepE2eeRead, markE2eeObserved, rememberE2eeRead } = await import('./e2eeEnvelope');
const { currentUser } = await import('./presenceStore');
const { initI18n } = await import('./i18n');
initI18n();
addMessages('en', en);
const base = { user: 'me', userId: 'user-1', timestamp: 1, type: 'text' };

beforeEach(() => {
	emitted.length = 0;
	sealed.length = 0;
	encryptResult = null;
	toasts.length = 0;
	line = true;
	online.set(true);
	keepForLater = null;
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

describe('an edit of an encrypted message', () => {
	const photo = { fileUrl: '/api/uploads/a.wabi', fileName: 'cat.jpg', fileSize: 5, attachmentEncryption: { scheme: 'dm-e2ee-v1', iv: 'x', epoch: 1 } };
	const inside = { type: 'file', files: [photo], replyTo: 'm1', isSpoiler: true };
	const old = { ...inside, text: 'teh cat', entities: [{ type: 'mention', offset: 0, length: 3 }] };
	const opened = () => rememberE2eeRead(markE2eeObserved({ ...base, ...old, id: 'p1' }), 'wabi-e2ee-v1:{"old":1}', old) as any;

	beforeEach(() => {
		channels.set([{ id: 'dm-3', type: 'dm' }]);
		encryptResult = { wireText: 'wabi-e2ee-v1:{"new":1}', epoch: 3 };
	});

	test('seals its photo, its reply and its kind again, because the server keeps only the new envelope', async () => {
		channelMessages.set({ 'dm-3': [opened()] });
		expect(await editMessage('dm-3', 'p1', 'the cat')).toBe(true);
		expect(sealed).toEqual([{ text: 'the cat', type: 'file', options: { files: [photo], replyTo: inside.replyTo, isSpoiler: true } }]);

		// The history sends the envelope with a nameless file beside it; a second edit starts from what this device knows.
		const wire = { ...base, id: 'p1', text: 'wabi-e2ee-v1:{"new":1}', files: [{ fileUrl: photo.fileUrl, fileName: 'encrypted.bin', fileSize: 0 }] };
		const again = keepE2eeRead(get(channelMessages)['dm-3'][0], wire) as any;
		expect(again).toMatchObject({ ...inside, text: 'the cat' });
		expect(again.entities).toBeUndefined();
		channelMessages.set({ 'dm-3': [again] });
		await editMessage('dm-3', 'p1', 'the cat!');
		expect(sealed.at(-1)).toEqual({ ...sealed[0], text: 'the cat!' });
	});

	test('a message this device has not opened stays as it is, and the reason is said', async () => {
		const rows = [{ ...base, id: 'p2', text: 'wabi-e2ee-v1:{"old":1}' }, markE2eeObserved({ ...base, id: 'p3', text: 'cannot be opened', e2eeUnreadable: 'no-key' }),
			{ ...opened(), id: 'p5', text: 'wabi-e2ee-v1:{"from my phone":1}' }] as any[];
		for (const row of rows) {
			channelMessages.set({ 'dm-3': [row] });
			expect(await editMessage('dm-3', row.id, 'something else')).toBe(false);
			expect(toasts.at(-1)).toContain('not open on this device');
			expect((get(channelMessages)['dm-3'][0] as any).text).toBe(row.text);
		}
		expect(emitted).toEqual([]);
	});

	test('its own echo does not close the words again', async () => {
		channelMessages.set({ 'dm-3': [opened()] });
		await editMessage('dm-3', 'p1', 'the cat');
		_updateOptimisticMessage('dm-3', (row: any) => row.id === 'p1', { text: emitted.at(-1)!.payload.newText, isEdited: true, entities: undefined });
		expect(get(channelMessages)['dm-3'][0]).toMatchObject({ ...inside, text: 'the cat', isEdited: true });
	});

	test('a photo from before the encryption goes along: the server shows no files beside an envelope', async () => {
		const files = [{ fileUrl: '/api/uploads/b.jpg?lk=1&ls=secret', fileName: 'b.jpg', fileSize: 5 }];
		channelMessages.set({ 'dm-3': [{ ...base, id: 'p4', type: 'file', text: 'old', files, entities: [{ start: 0, end: 3 }] } as any] });
		await editMessage('dm-3', 'p4', 'new');
		expect(sealed).toEqual([{ text: 'new', type: 'file', options: { files: [{ ...files[0], fileUrl: '/api/uploads/b.jpg' }] } }]);
	});
});

describe('an edit that cannot leave', () => {
	const said = () => toasts.at(-1) ?? '';
	const row = () => (get(channelMessages).general[0] as any);
	beforeEach(() => {
		channels.set([{ id: 'general', type: 'text' }]);
		currentUser.set({ id: 'user-1', dbUserId: 1, username: 'me' } as any);
		channelMessages.set({ general: [{ ...base, id: 'm20', clientMessageId: 'optimistic:a', text: 'teh cat' } as any] });
	});

	test('reaches a message that got its id while it was being corrected', async () => {
		expect(await editMessage('general', 'optimistic:a', 'the cat')).toBe(true);
		expect(emitted.at(-1)?.payload).toEqual({ channelId: 'general', messageId: 'm20', newText: 'the cat' });
	});

	test('waits in its field for a message that has not arrived, and says so', async () => {
		channelMessages.set({ general: [{ ...base, id: 'optimistic:a', clientMessageId: 'optimistic:a', deliveryState: 'sending', text: 'teh cat' } as any] });
		expect(await editMessage('general', 'optimistic:a', 'the cat')).toBe(false);
		expect([emitted.length, row().text, said()]).toEqual([0, 'teh cat', en.delivery.edit_too_early]);
	});

	test('is taken back when there is no line, or no room to keep it for later', async () => {
		line = false;
		expect(await editMessage('general', 'm20', 'the cat')).toBe(false);
		expect([row().text, said()]).toEqual(['teh cat', en.delivery.edit_offline]);
		line = true;
		online.set(false);
		keepForLater = async () => { throw new Error('no space left'); };
		expect(await editMessage('general', 'm20', 'the cat')).toBe(false);
		expect(row().text).toBe('teh cat');
		expect(said()).toContain(en.delivery.why_not_kept);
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

test('what is said in a live room never waits on this device: without a line it stays in its field', async () => {
	const kept: unknown[] = [];
	keepForLater = async (...what: unknown[]) => { kept.push(what); return 'a1'; };
	online.set(false);
	channels.set([{ id: 'tonight', type: 'text', autoDeleteAfter: 'live' }, { id: 'dm-9', type: 'dm', autoDeleteAfter: 'live' }, { id: 'general', type: 'text', autoDeleteAfter: '24h' }]);
	channelMessages.set({ tonight: [{ ...base, id: 'live_1', text: 'here' } as any] });
	for (const room of ['tonight', 'dm-9']) expect(await sendMessage(room, 'only for now')).toEqual({ ok: false, reason: 'no_socket' });
	expect(await editMessage('tonight', 'live_1', 'only for now')).toBe(false);
	expect(toasts).toEqual(['Not connected. The message was not changed.']);
	expect(get(channelMessages)).toEqual({ tonight: [expect.objectContaining({ id: 'live_1', text: 'here' })] });
	expect(kept).toEqual([]);

	// Everywhere else it waits, as before.
	expect(await sendMessage('general', 'later')).toMatchObject({ ok: true, queuedOffline: true });
	expect(kept).toHaveLength(1);
	expect(emitted).toEqual([]);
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
