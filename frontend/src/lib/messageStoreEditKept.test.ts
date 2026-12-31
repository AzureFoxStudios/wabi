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
mock.module('./socketConnection', () => ({ getSocket: () => (line ? socket : null), connected: writable(true) }));
/** There is a queue on this device. */
let waits = false;
mock.module('$lib/wabidb', () => ({ getWabiDB: () => (waits ? { keepEdit: async () => {}, settleEdit: async () => {} } : null) }));
const toasts: string[] = [];
mock.module('./toast', () => ({ showToast: (text: string) => { toasts.push(text); } }));
mock.module('./e2ee', () => ({
	E2EE_MESSAGE_PREFIX: 'wabi-e2ee-v1:',
	encryptMessageForChannel: async (_channelId: string, text: string, type: string, options: Record<string, unknown> = {}) => {
		sealed.push({ text, type, options });
		return encryptResult;
	},
	prepareIncomingE2eeMessage: async (_channelId: string, message: any) => message,
	forgetReadable: () => {},
	knownReadable: () => false,
	standing: () => 'readable',
	askStanding: async () => {},
	whenTold: () => {}
}));
const channels = writable<any[]>([]);
mock.module('./channelStore', () => ({ channels, joinChannel: () => {} }));

const { channelMessages, _updateOptimisticMessage } = await import('./messageStore');
const { editMessage } = await import('./messageEdits');
const { contentStaysOnDevice } = await import('./privacy/contentEgress');
const { keepE2eeRead, markE2eeObserved, rememberE2eeRead } = await import('./e2eeEnvelope');
const { currentUser } = await import('./presenceStore');
const { initI18n } = await import('./i18n');
// The app does this with the real queue: without it nothing says that sending later is on.
(await import('./wabidb/scopes/registry')).bootstrapCoreScopes();
initI18n();
addMessages('en', en);
const base = { user: 'me', userId: 'user-1', timestamp: 1, type: 'text' };

beforeEach(() => {
	emitted.length = 0;
	sealed.length = 0;
	encryptResult = null;
	toasts.length = 0;
	line = true;
	waits = false;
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

describe('an edit of a message that has just been sent', () => {
	const row = () => (get(channelMessages).general[0] as any);
	beforeEach(() => {
		channels.set([{ id: 'general', type: 'text' }]);
		currentUser.set({ id: 'user-1', dbUserId: 1, username: 'me' } as any);
	});

	test('reaches it when it got its id while it was being corrected', async () => {
		channelMessages.set({ general: [{ ...base, id: 'm20', clientMessageId: 'optimistic:a', text: 'teh cat' } as any] });
		expect(await editMessage('general', 'optimistic:a', 'the cat')).toBe(true);
		expect(emitted.at(-1)?.payload).toEqual({ channelId: 'general', messageId: 'm20', newText: 'the cat' });
	});

	test('waits in its field when the message has not arrived, and says so', async () => {
		channelMessages.set({ general: [{ ...base, id: 'optimistic:a', clientMessageId: 'optimistic:a', deliveryState: 'sending', text: 'teh cat' } as any] });
		expect(await editMessage('general', 'optimistic:a', 'the cat')).toBe(false);
		expect([emitted.length, row().text, toasts.at(-1)]).toEqual([0, 'teh cat', en.delivery.edit_too_early]);
	});

	test('a guest needs a connection: nothing written here belongs to an account', async () => {
		channelMessages.set({ general: [{ ...base, id: 'm20', text: 'teh cat' } as any] });
		line = false;
		waits = true;
		expect(await editMessage('general', 'm20', 'the cat')).toBe(false);
		expect(row().text).toBe('teh cat');
		expect(toasts.at(-1)).toContain(en.delivery.why_needs_account);
		waits = false;
		expect(await editMessage('general', 'm20', 'the cat')).toBe(false);
		expect(toasts.at(-1)).toBe(en.delivery.edit_offline);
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
