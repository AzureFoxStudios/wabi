import { expect, mock, test } from 'bun:test';
import { get } from 'svelte/store';

// Caught: notes and bookmarks in a PDF were gone the next time the Reader opened.
mock.module('$app/environment', () => ({ browser: true, building: false, dev: false }));
mock.module('./authSession', () => ({ onAuthSessionCleared: () => () => {} }));
mock.module('./serverUrl', () => ({ getServerUrl: () => 'https://one.example' }));
const values = new Map<string, string>();
Object.assign(globalThis, {
	localStorage: { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => void values.set(key, value), removeItem: (key: string) => void values.delete(key) }
});

const workspace = await import('./readerWorkspace');
const at = { block: 2, offset: 0.5, progress: 0.25 };
let starts = 0;
/** The page is loaded again: this module reads the device once, when it starts. */
const startAgain = async () => (await import(`./readerLibrary?start=${++starts}`)) as typeof import('./readerLibrary');

const kinds: Record<string, () => void> = {
	'a text': () => workspace.openReaderDocument('Text', 'words', 'markdown', 'pasted'),
	'a PDF': () => workspace.openReaderImageDocument('Leaves', [{ url: 'blob:1', alt: '1', digest: 'a' }, { url: 'blob:2', alt: '2', digest: 'b' }]),
	'pictures without a digest': () => workspace.openReaderImageDocument('Loose', [{ url: '/one.png', alt: '1' }]),
	'your own copy': () => workspace.openReaderStableDocument({ documentId: 'local-1', title: 'Copy', content: 'words', format: 'markdown' })
};

for (const [name, open] of Object.entries(kinds)) {
	test(`notes, bookmarks and the place in ${name} are there after the next two starts`, async () => {
		values.clear();
		open();
		const key = get(workspace.readerSelection)!.docKey;
		const first = await startAgain();
		first.addReaderNote(key, 'my note', at);
		first.addReaderBookmark(key, 'here', at);
		first.saveReaderAnchor(key, at);
		await startAgain();
		const record = get((await startAgain()).readerLibrary)[key];
		expect(record?.notes.map((note) => note.text)).toEqual(['my note']);
		expect(record?.bookmarks.map((mark) => mark.label)).toEqual(['here']);
		expect(record?.anchor).toEqual(at);
	});
}

test('what is not a document of the Reader is left out', async () => {
	values.set('wabi:reader:library:v1', '{"__proto__":{"notes":[]},"other-1":{"notes":[]},"rdoc-1":{"notes":[]}}');
	expect(Object.keys(get((await startAgain()).readerLibrary))).toEqual(['rdoc-1']);
});
