import { describe, expect, test } from 'bun:test';
import { get } from 'svelte/store';
import { createReaderDocumentRecord, documentKept, learnReaderDocumentOrigin, readerDocuments } from './readerDocuments';
import type { ReaderDocumentSelection } from './readerWorkspace';

const base: ReaderDocumentSelection = {
	id: 'reader-source',
	docKey: 'content-derived',
	sourceDocKey: 'chat:message-42',
	title: 'Same content',
	content: 'identical body',
	format: 'markdown',
	updatedAt: 1,
	source: 'chat',
	contentType: 'text'
};

describe('Reader first-edit contract', () => {
	test('working copies retain stable source identity independently of content', () => {
		const first = createReaderDocumentRecord(base, 'draft-a', 10, 'server-a|user:1');
		const second = createReaderDocumentRecord(
			{ ...base, sourceDocKey: 'chat:message-43' },
			'draft-b',
			10,
			'server-a|user:1'
		);
		expect(first.sourceDocKey).toBe('chat:message-42');
		expect(second.sourceDocKey).toBe('chat:message-43');
	});

	test('a document made from a kept message stays as private as the message', () => {
		const post = { author: 'anna', at: 1, roomId: 'dm_1', room: 'anna', messageId: '42', pictures: [] };
		const from = (selection: Partial<ReaderDocumentSelection>) => createReaderDocumentRecord({ ...base, ...selection }, 'draft', 10, 'server-a|user:1');
		const kept = from({ remoteMedia: false, post: { ...post, kept: 'encryption-pending' } });
		expect(documentKept(kept)).toEqual({ reason: 'encryption-pending', roomId: 'dm_1' });
		expect(documentKept(from({ remoteMedia: false, post }))).toEqual({ reason: 'encrypted-message', roomId: 'dm_1' });
		// Opened again as a document of its own, and copied from there.
		expect(documentKept(from({ source: 'document', kept: documentKept(kept)! }))).toEqual({ reason: 'encryption-pending', roomId: 'dm_1' });
		expect(documentKept(from({ post }))).toBeNull();
		// From before this was written down.
		const { kept: _kept, ...old } = from({ source: 'document' });
		expect(documentKept({ ...old, source: 'chat' })).toEqual({ reason: 'encrypted-message', roomId: '' });
		// Its draft was thrown away once, and it was changed again.
		expect(old.sourceDocKey).toStartWith('chat:');
		expect(documentKept(old)).not.toBeNull();
		expect(documentKept({ source: 'pasted', sourceDocKey: 'pasted:1' })).toBeNull();
	});

	test('an older document learns its chat when its message is open again, and only then', () => {
		const post = { author: 'anna', at: 1, roomId: 'dm_1', room: 'anna', messageId: '42', pictures: [] };
		const written = createReaderDocumentRecord(base, 'older', 10, 'server-a|user:1');
		const { kept: _kept, ...old } = written;
		const learn = (record: typeof written, selection: Partial<ReaderDocumentSelection>) => {
			readerDocuments.set({ older: record });
			learnReaderDocumentOrigin(record, { ...base, ...selection });
			return get(readerDocuments).older;
		};
		expect(learn(old, { post }).kept).toBeNull();
		expect(learn(old, { post: { ...post, kept: 'encrypted-message' }, remoteMedia: false }).kept).toEqual({ reason: 'encrypted-message', roomId: 'dm_1' });
		// Its draft was discarded once, and since then it only knew that nobody knows.
		const discarded = { ...old, kept: { reason: 'encrypted-message' as const, roomId: '' } };
		expect(learn(discarded, { post }).kept).toBeNull();
		// A text file from a chat: the server holds it in the open.
		expect(learn({ ...old, sourceDocKey: 'rdoc-1' }, { remoteMedia: false }).kept).toBeNull();
		// Opened from the list, or without its room, nothing is known. What is known stays as it is.
		expect(learn(old, { source: 'document' })).toBe(old);
		expect(learn(discarded, { post: { ...post, roomId: '' }, remoteMedia: false })).toBe(discarded);
		const kept = { ...old, kept: { reason: 'encrypted-message' as const, roomId: 'dm_1' } };
		expect(learn(kept, { post })).toBe(kept);
		readerDocuments.set({});
	});
});
