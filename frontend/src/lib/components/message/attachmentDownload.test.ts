import { expect, test } from 'bun:test';
import { saveAttachment, type DownloadTools } from './attachmentDownload';

const file = { fileUrl: '/uploads/a.pdf', fileName: 'a.pdf' };
const sealed = { ...file, attachmentEncryption: { scheme: 'dm-e2ee-v1' as const, iv: 'x' } };

function tools(patch: Partial<DownloadTools> = {}) {
	const said: string[] = [];
	const saved: string[] = [];
	const all: DownloadTools = {
		fetchBlob: async (url) => { if (url.includes('gone')) throw new Error('Download failed (404)'); return new Blob(['x']); },
		decrypt: async (blob) => blob,
		save: (_blob, name) => { saved.push(name); },
		say: (key) => { said.push(key); },
		...patch
	};
	return { said, saved, all };
}

test('a download that fails says so, and the next file still comes', async () => {
	const { said, saved, all } = tools();
	for (const name of ['one', 'gone', 'three']) await saveAttachment({ fileUrl: `/uploads/${name}`, fileName: name }, all);
	expect(saved).toEqual(['one', 'three']);
	expect(said).toEqual(['lore_channel.download_failed']);
});

test('an encrypted file is saved opened, or not at all', async () => {
	const opened = new Blob(['opened']);
	const good = tools({ decrypt: async () => opened, save: (blob, name) => { expect(blob).toBe(opened); good.saved.push(name); } });
	await saveAttachment(sealed, good.all);
	expect(good.saved).toEqual(['a.pdf']);
	const bad = tools({ decrypt: async () => { throw new Error('no key'); } });
	await saveAttachment(sealed, bad.all);
	expect(bad.saved).toEqual([]);
	expect(bad.said).toEqual(['messages.errors.decrypt_failed']);
});
