import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

let encryptCalls = 0;
let uploadedNames: string[] = [];
let sealed: File[] = [];

mock.module('$lib/e2ee', () => ({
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
mock.module('$lib/api', () => ({
	createMediaAlbum: async () => ({ id: 1, name: 'Album' }),
	addMediaAlbumItem: async () => {}
}));
mock.module('$lib/i18n', () => ({ _: { subscribe: () => () => {} } }));
mock.module('$lib/confirm', () => ({ confirmAction: async () => true }));
mock.module('./uploadResumable', () => ({
	uploadFileResumable: async (file: File) => {
		uploadedNames.push(file.name);
		return { fileUrl: '/uploads/test', attachmentStorage: undefined };
	}
}));

let copied: Record<string, unknown>[] = [];
mock.module('./smallCopy', () => ({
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
		albumScopeType: null,
		albumScopeId: null,
		targetAlbumId: null,
		getCompressionMetadata: () => undefined,
		onProgress: () => {}
	};
}

describe('upload E2EE boundary', () => {
	beforeEach(() => {
		encryptCalls = 0;
		uploadedNames = [];
		copied = [];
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
