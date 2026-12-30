import { afterEach, expect, test } from 'bun:test';
import { findAlbumRoom } from './albums';

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

test('an album names its room; one that is gone or closed names none, and a failure is no answer', async () => {
	const asked: string[] = [];
	const answers = [
		Response.json({ album: { id: 'alb_1', scope_type: 'channel', scope_id: 'ch_art', name: 'Lakes' } }),
		Response.json({ album: { id: 'alb_2', scope_type: 'dm', scope_id: 'dm_7', name: 'Ours' } }),
		Response.json({ error: 'Album not found' }, { status: 404 }),
		Response.json({ error: 'Forbidden' }, { status: 403 }),
		new Response(null, { status: 502 })
	];
	globalThis.fetch = (async (url: RequestInfo | URL) => { asked.push(String(url)); return answers.shift()!; }) as typeof fetch;
	expect(await findAlbumRoom('token', 'alb_1')).toBe('ch_art');
	expect(asked[0]).toEndWith('/api/albums/alb_1');
	for (const id of ['alb_2', 'alb_3', 'alb_4']) expect(await findAlbumRoom('token', id)).toBeNull();
	await expect(findAlbumRoom('token', 'alb_5')).rejects.toThrow();
	expect(asked).toHaveLength(5);
});
