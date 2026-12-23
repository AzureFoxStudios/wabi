import { afterEach, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { reorderMediaAlbumItems } from './albums';

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

test('a new order goes to the server the way it takes it, and its answer can be shown', async () => {
	let sent: { url: string; method?: string; body: unknown } | null = null;
	globalThis.fetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
		sent = { url: String(url), method: init?.method, body: JSON.parse(String(init?.body)) };
		return Response.json({ items: [{ id: 'item_2', attachment_name: 'two.png', attachment_url: '/uploads/two.png', added_by: 7 }] });
	}) as typeof fetch;
	const items = await reorderMediaAlbumItems('token', 'alb_1' as unknown as number, ['item_2', 'item_1'] as unknown as number[]);
	expect(sent!.url).toEndWith('/api/albums/alb_1/items/reorder');
	expect(sent!.method).toBe('PUT');
	expect(sent!.body).toEqual({ itemIds: ['item_2', 'item_1'] });
	expect(items[0]).toMatchObject({ attachmentName: 'two.png', attachmentUrl: '/uploads/two.png', addedBy: 7 });
});

test('"Featured" is not offered while the server cannot keep it', () => {
	const view = (name: string) => readFileSync(new URL(`../components/media-albums/${name}`, import.meta.url), 'utf8');
	for (const name of ['MediaAlbumsTabImpl.svelte', 'AlbumItemsHeader.svelte']) {
		expect(view(name)).not.toMatch(/onFeature|toggleFeatured|feature_album/);
	}
});
