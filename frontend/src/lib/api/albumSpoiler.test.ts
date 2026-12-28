import { afterEach, expect, test } from 'bun:test';
import { addMediaAlbumItem, normalizeAlbumItem, setMediaAlbumItemSpoiler } from './albums';

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

type Sent = { method: string; path: string; body: unknown };
/** A server that keeps the spoiler mark, or one from before it that drops the field without a word. */
function server(knowsSpoilers: boolean): Sent[] {
	const sent: Sent[] = [];
	globalThis.fetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
		const body = init?.body ? JSON.parse(String(init.body)) : undefined;
		sent.push({ method: init?.method ?? 'GET', path: String(url).replace(/^.*\/api/, '/api'), body });
		if (init?.method === 'DELETE') return new Response(null, { status: 204 });
		return Response.json({ item: { id: 'item_9', album_id: 'alb_1', attachment_name: 'end.png', ...(knowsSpoilers ? { spoiler: body.spoiler === true } : {}) } });
	}) as typeof fetch;
	return sent;
}
const album = 'alb_1' as unknown as number, picture = 'item_9' as unknown as number;
const file = { attachmentUrl: '/uploads/end.png', attachmentName: 'end.png' };

test('the mark goes to the server and comes back', async () => {
	const sent = server(true);
	expect((await addMediaAlbumItem('token', album, { ...file, spoiler: true })).spoiler).toBe(true);
	expect((await setMediaAlbumItemSpoiler('token', album, picture, false)).spoiler).toBe(false);
	expect(sent.at(-1)).toEqual({ method: 'PUT', path: '/api/albums/alb_1/items/item_9/spoiler', body: { spoiler: false } });
});

test('a server that cannot cover it does not keep it bare', async () => {
	const sent = server(false);
	await expect(addMediaAlbumItem('token', album, { ...file, spoiler: true })).rejects.toThrow('cannot cover');
	expect(sent.map(({ method, path }) => `${method} ${path}`)).toEqual(['POST /api/albums/alb_1/items', 'DELETE /api/albums/alb_1/items/item_9']);
	// Without the wish it is added as ever.
	expect((await addMediaAlbumItem('token', album, file)).spoiler).toBe(false);
});

test('only a real yes covers a picture', () => {
	expect([{ spoiler: true }, { spoiler: false }, {}, { spoiler: 'true' }].map((raw) => normalizeAlbumItem(raw).spoiler)).toEqual([true, false, false, false]);
});
