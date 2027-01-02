import { afterEach, expect, test } from 'bun:test';
import { checkMediaAlbum, findAlbumRoom } from './albums';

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

test('a look for an album waits for no more than the status, a few seconds at most, and ends with Stop', async () => {
	const nobody = () => new Promise<Response>(() => {});
	/** Their words never come to an end. */
	const answers = [200, 404].map((status) => async () => new Response(new ReadableStream({ pull() {} }), { status }));
	globalThis.fetch = (() => (answers.shift() ?? nobody)()) as unknown as typeof fetch;
	const look = (stop?: AbortSignal) => checkMediaAlbum('token', 1, stop).then(() => 'there', (error) => error.status ?? error.name);
	expect([await look(), await look()]).toEqual(['there', 404]);

	const stop = new AbortController();
	const stopped = look(stop.signal);
	stop.abort();
	expect(await stopped).toBe('AbortError');

	const real = globalThis.setTimeout, waits: number[] = [];
	globalThis.setTimeout = ((end: () => void, ms: number) => { waits.push(ms); return real(end, 1); }) as unknown as typeof setTimeout;
	try { expect(await look()).toBe('RequestTimeoutError'); } finally { globalThis.setTimeout = real; }
	expect(waits).toEqual([5000]);
});
