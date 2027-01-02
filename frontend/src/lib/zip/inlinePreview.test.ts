import { describe, expect, test } from 'bun:test';
import { get } from 'svelte/store';
import { createInlinePreview, type InlineContent } from './inlinePreview';
import type { ZipPreviewEntry } from './zipPreview';

const entry = (path: string): ZipPreviewEntry => ({
	path,
	compressedSize: 1,
	uncompressedSize: 1,
	compressionMethod: 0,
	isDirectory: false,
	encrypted: false,
	localHeaderOffset: 0
});

/** A preview whose files arrive when the test says so. */
function slowArchive() {
	const waiting = new Map<ZipPreviewEntry, { arrive: (content: InlineContent) => void; fail: (error: unknown) => void }[]>();
	const urls: string[] = [];
	const preview = createInlinePreview({
		read: (asked) =>
			new Promise((arrive, fail) => {
				waiting.set(asked, [...(waiting.get(asked) ?? []), { arrive, fail }]);
			}),
		createUrl: (image) => {
			urls.push(`blob:${image.size}`);
			return `blob:${image.size}`;
		},
		revokeUrl: (url) => void urls.splice(urls.indexOf(url), 1)
	});
	const settled = () => new Promise((next) => setTimeout(next, 0));
	return { preview, urls, settled, next: (asked: ZipPreviewEntry) => waiting.get(asked)!.shift()! };
}

describe('previews of files inside an archive', () => {
	const a = entry('a.txt');
	const b = entry('b.txt');

	test('a file that arrives late never lands in the box of the one chosen after it', async () => {
		const { preview, urls, next, settled } = slowArchive();
		void preview.toggle(a);
		void preview.toggle(b);
		next(b).arrive({ text: 'b' });
		await settled();
		next(a).arrive({ image: new Blob(['late']) });
		await settled();
		expect(get(preview.shown)).toEqual({ entry: b, loading: false, text: 'b', imageUrl: null, error: null });
		expect(urls).toEqual([]);
	});

	test('nor does the reason why the first one failed', async () => {
		const { preview, next, settled } = slowArchive();
		void preview.toggle(a);
		void preview.toggle(b);
		next(a).fail(new Error('aborted'));
		await settled();
		expect(get(preview.shown).loading).toBe(true);
		next(b).arrive({ text: 'b' });
		await settled();
		expect(get(preview.shown)).toEqual({ entry: b, loading: false, text: 'b', imageUrl: null, error: null });
	});

	test('pressing the button of a file that still loads closes its box, for good', async () => {
		const { preview, urls, next, settled } = slowArchive();
		void preview.toggle(a);
		void preview.toggle(a);
		expect(get(preview.shown).entry).toBeNull();
		next(a).arrive({ image: new Blob(['late']) });
		await settled();
		expect(get(preview.shown).entry).toBeNull();
		expect(urls).toEqual([]);
	});

	test('a picture is let go when its box closes', async () => {
		const { preview, urls, next, settled } = slowArchive();
		void preview.toggle(a);
		next(a).arrive({ image: new Blob(['12345']) });
		await settled();
		expect(get(preview.shown).imageUrl).toBe('blob:5');
		void preview.toggle(b);
		expect(urls).toEqual([]);
	});
});
