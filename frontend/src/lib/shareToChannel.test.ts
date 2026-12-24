import { afterEach, describe, expect, test } from 'bun:test';
import { buildSharePayload } from './shareToChannel';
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
});
