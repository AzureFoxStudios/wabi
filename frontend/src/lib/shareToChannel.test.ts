import { afterEach, describe, expect, test } from 'bun:test';
import { buildShareLink, buildSharePayload, buildShareRefText, copyToClipboard } from './shareToChannel';
import { readShareLink } from './forumReferences';
import { closeShareModal, openShareModal, setShareMount } from './shareStore';
import type { ObjectRefRecord } from './objectRefRegistry';

const record = { kind: 'gallery_work', id: 'work-1', slug: 'blue-bowl', title: 'Blue bowl.jpg', channelId: 'ch_1' } as ObjectRefRecord;

describe('share to channel', () => {
	afterEach(() => { closeShareModal(); setShareMount(null); });

	// The menu item set a store nothing listened to, so choosing it did nothing.
	test('asking to share shows the dialog, and closing it takes it down', async () => {
		const seen: string[] = [];
		setShareMount(async ({ record }) => { seen.push(`shown ${record.id}`); return () => seen.push('gone'); });
		openShareModal(record);
		await Promise.resolve(); await Promise.resolve();
		expect(seen).toEqual(['shown work-1']);
		closeShareModal();
		expect(seen).toEqual(['shown work-1', 'gone']);
	});

	test('a dialog closed before it finished loading never appears', async () => {
		let finish = (_: () => void) => {}; let gone = 0;
		setShareMount(() => new Promise((resolve) => { finish = resolve; }));
		openShareModal(record);
		closeShareModal();
		finish(() => { gone += 1; });
		await Promise.resolve(); await Promise.resolve();
		expect(gone).toBe(1);
	});

	test('the reference is marked exactly where it stands, with or without words before it', () => {
		for (const note of ['', '  look at ^g/blue-bowl  ']) {
			const { text, entities } = buildSharePayload(record, note);
			expect(text.slice(entities[0].start, entities[0].end)).toBe('^g/blue-bowl');
			expect(text.trimEnd().endsWith('^g/blue-bowl')).toBe(true);
			expect(entities[0].end).toBe(text.trimEnd().length);
		}
		expect(buildSharePayload(record, ' For the shelf ').text.startsWith('For the shelf ^g/')).toBe(true);
	});

	test('a covered work goes by its number, also from the card of somebody who uncovered it', () => {
		for (const title of ['Spoiler', 'Blue bowl.jpg']) {
			const covered = { ...record, title, covered: true, sentAs: 'Spoiler' };
			expect(buildShareRefText(covered)).toBe('^g/work-1');
			const sent = buildSharePayload(covered);
			expect(sent.text).toBe('^g/work-1 ');
			expect(JSON.stringify(sent)).not.toMatch(/blue/i);
		}
		expect(buildShareRefText(record)).toBe('^g/blue-bowl');
	});
});

describe('copying', () => {
	const real = { navigator: Object.getOwnPropertyDescriptor(globalThis, 'navigator'), document: Object.getOwnPropertyDescriptor(globalThis, 'document'), element: Object.getOwnPropertyDescriptor(globalThis, 'HTMLElement') };
	const put = (name: string, value: unknown) => Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
	afterEach(() => {
		for (const [name, was] of [['navigator', real.navigator], ['document', real.document], ['HTMLElement', real.element]] as const) {
			if (was) Object.defineProperty(globalThis, name, was);
			else delete (globalThis as Record<string, unknown>)[name];
		}
	});
	/** A page as a server on plain http has it: no clipboard, only the old command, which may refuse. */
	function plainPage(works: boolean) {
		const copied: string[] = [];
		const field = { value: '', readOnly: false, style: { cssText: '' }, chosen: '', select() { this.chosen = this.value; }, setSelectionRange(from: number, to: number) { this.chosen = this.value.slice(from, to); }, remove() {} };
		put('HTMLElement', class {});
		put('navigator', {});
		put('document', { activeElement: null, body: { append() {} }, createElement: () => field, execCommand: () => { if (works) copied.push(field.chosen); return works; } });
		return copied;
	}

	test('the clipboard of the browser is used when there is one', async () => {
		const copied = plainPage(true);
		const written: string[] = [];
		put('navigator', { clipboard: { writeText: async (text: string) => { written.push(text); } } });
		await copyToClipboard('https://wabi.test/c/ch_1');
		expect(written).toEqual(['https://wabi.test/c/ch_1']);
		expect(copied).toEqual([]);
	});

	test('a server on plain http copies the old way, and nobody hears "copied" when nothing was', async () => {
		const copied = plainPage(true);
		await copyToClipboard('https://wabi.test/c/ch_1');
		expect(copied).toEqual(['https://wabi.test/c/ch_1']);
		plainPage(false);
		await expect(copyToClipboard('https://wabi.test/c/ch_1')).rejects.toThrow();
	});
});

test('the app can read every link it copies', () => {
	const read = (part: Partial<ObjectRefRecord>) => readShareLink(new URL(buildShareLink({ ...record, ...part } as ObjectRefRecord, 'https://wabi.test')));
	expect(read({ id: 'album-alb_17-item-item_1e' })).toEqual({ kind: 'gallery_work', channelId: 'ch_1', workId: 'album-alb_17-item-item_1e' });
	expect(read({ kind: 'forum_post', id: 'post_4' })).toEqual({ kind: 'forum_post', channelId: 'ch_1', postId: 'post_4' });
	expect(read({ kind: 'place', id: 'shed', channelId: undefined })).toEqual({ kind: 'place', placeId: 'shed' });
});
