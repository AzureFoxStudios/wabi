import { afterEach, expect, test } from 'bun:test';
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
