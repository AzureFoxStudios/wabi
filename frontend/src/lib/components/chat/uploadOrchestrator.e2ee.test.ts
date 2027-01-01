import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

let encryptCalls = 0;
let uploadedNames: string[] = [];
let sealed: File[] = [];

mock.module('$lib/e2ee', () => ({
	getE2eeRoomStatus: async () => ({ enabled: true }),
	storedE2eeRoomStatus: () => ({ enabled: true }),
	encryptAttachmentForChannel: async (_channelId: string, file: File) => {
		encryptCalls += 1;
		sealed.push(file);
		return {
			file: new File(['ciphertext'], 'opaque.wabi', { type: 'application/octet-stream' }),
			metadata: {
				scheme: 'dm-e2ee-v1', iv: 'iv', mimeType: file.type, originalSize: file.size,
				epoch: 1, chunkSize: 1024, noncePrefix: 'nonce', fileId: 'file-1'
			}
		};
	}
}));
let addedTo: unknown[] = [];
const unused = async () => { throw new Error('not here'); };
mock.module('$lib/api', () => ({
	MediaAlbumApiError: class extends Error {},
	createMediaAlbum: async () => ({ id: 1, name: 'Album' }),
	addMediaAlbumItem: async (_token: string, albumId: unknown) => { addedTo.push(albumId); return { albumId, spoiler: false }; },
	checkMediaAlbum: unused, listMediaAlbums: unused, listMediaAlbumItems: unused, deleteMediaAlbumItem: unused, setMediaAlbumItemSpoiler: unused, setMediaAlbumItemWords: unused
}));
const session = await import('$lib/authSession');
mock.module('$lib/authSession', () => ({ ...session, getAuthToken: () => 'token' }));
mock.module('$lib/i18n', () => ({ _: { subscribe: () => () => {} } }));
mock.module('$lib/confirm', () => ({ confirmAction: async () => true }));
mock.module('./uploadResumable', () => ({
	UploadRefusedError: class extends Error {},
	untilAnswered: (ask: () => unknown) => ask(),
	uploadFileResumable: async (file: File) => {
		uploadedNames.push(file.name);
		return { fileUrl: '/uploads/test', attachmentStorage: undefined };
	}
}));

let copied: Record<string, unknown>[] = [];
mock.module('./smallCopy', () => ({
	makeSmallCopy: async () => null,
	addSmallCopy: async (photo: Record<string, unknown>) => { copied.push(photo); return { width: 9, height: 6 }; }
}));

const { orchestrateUpload } = await import('./uploadOrchestrator');

function context(channelType: string) {
	return {
		files: [new File(['hello'], 'hello.txt', { type: 'text/plain' })],
		channelId: 'ch_test',
		channelType,
		dmChannelId: undefined,
		dmOtherDbUserId: null,
		authToken: null,
		messageInput: '',
		replyToId: undefined,
		markAsSpoiler: false,
		captionEntities: [],
		createAlbum: false,
		albumName: '',
		albumNameSuggested: false,
		albumScopeType: null,
		albumScopeId: null,
		targetAlbum: null,
		getCompressionMetadata: () => undefined,
		onProgress: () => {}
	};
}

describe('upload E2EE boundary', () => {
	beforeEach(() => {
		encryptCalls = 0;
		uploadedNames = [];
		copied = [];
		addedTo = [];
	});

	const album = { authToken: 'token', createAlbum: true, albumName: 'Trip', albumScopeType: 'dm' as const, albumScopeId: 'ch_test' };

	test('an album in an encrypted chat is refused before anything goes up, not after everything did', async () => {
		const files = [context('group').files[0], context('group').files[0]];
		await expect(orchestrateUpload({ ...context('group'), ...album, files })).rejects.toThrow('album');
		expect(uploadedNames).toEqual([]);
	});

	test('pictures put into an album that exists say in the chat which one it is', async () => {
		const files = [context('text').files[0], context('text').files[0]];
		// Album ids are texts, whatever their type says.
		const targetAlbum = { id: 'alb_7' as unknown as number, name: 'Garden' };
		const sent = await orchestrateUpload({ ...context('text'), ...album, files, targetAlbum });
		expect(addedTo).toEqual(['alb_7', 'alb_7']);
		expect(sent.text).toBe('Shared 2 photos in album "Garden"');
	});

	test('the small copy is asked for after the photo, as private as the photo, and goes with the message', async () => {
		const open = await orchestrateUpload(context('text'));
		const sealed = await orchestrateUpload(context('dm'));
		expect(copied).toMatchObject([
			{ fileUrl: '/uploads/test', channelId: 'ch_test', encrypted: false }, { fileUrl: '/uploads/test', channelId: 'ch_test', encrypted: true }
		]);
		// Made from the picture itself, never from what was encrypted.
		expect(copied.map(({ file }) => (file as File).name)).toEqual(['hello.txt', 'hello.txt']);
		expect([open.options.smallCopy, sealed.options.smallCopy]).toEqual([{ width: 9, height: 6 }, { width: 9, height: 6 }]);
		const two = await orchestrateUpload({ ...context('text'), files: [...context('text').files, ...context('text').files] });
		expect(two.options.files).toMatchObject([{ smallCopy: { width: 9, height: 6 } }, { smallCopy: { width: 9, height: 6 } }]);
	});

	test('an encrypted message with very many files stays short enough to be sent', async () => {
		const files = Array.from({ length: 101 }, () => context('dm').files[0]);
		const sealed = await orchestrateUpload({ ...context('dm'), files });
		expect((sealed.options.files as { smallCopy?: unknown }[]).some(({ smallCopy }) => smallCopy)).toBe(false);
		await orchestrateUpload({ ...context('text'), files });
		expect(copied).toHaveLength(101);
	});

	test('shared-channel upload never probes or encrypts through private-room E2EE', async () => {
		const result = await orchestrateUpload(context('text'));
		expect(encryptCalls).toBe(0);
		expect(uploadedNames).toEqual(['hello.txt']);
		expect(result.options.attachmentEncryption).toBeUndefined();
	});

	test('DM upload still encrypts before upload', async () => {
		const result = await orchestrateUpload(context('dm'));
		expect(encryptCalls).toBe(1);
		expect(uploadedNames).toEqual(['opaque.wabi']);
		expect(result.options.attachmentEncryption).toBeTruthy();
	});

	test('a photo loses its place before it is encrypted', async () => {
		sealed = [];
		const photo = new File([readFileSync(join(import.meta.dir, '../../../../test/fixtures/place/photo.jpg'))], 'boat.jpg', { type: 'image/jpeg' });
		await orchestrateUpload({ ...context('dm'), files: [photo] });
		expect(await photo.text()).toContain('ATLANTIC');
		expect(await sealed[0].text()).not.toContain('ATLANTIC');
	});

	test('private group upload still encrypts before upload', async () => {
		await orchestrateUpload(context('group'));
		expect(encryptCalls).toBe(1);
		expect(uploadedNames).toEqual(['opaque.wabi']);
	});
});
