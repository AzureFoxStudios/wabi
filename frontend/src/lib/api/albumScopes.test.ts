import { afterEach, expect, mock, test } from 'bun:test';

// Joining the room first is a request of its own; here only the lists count.
const access = await import('./channelAccess');
mock.module('./channelAccess', () => ({ ...access, fetchChannel: (_channel: string, url: string, init?: RequestInit) => fetch(url, init) }));
const { listMediaAlbums } = await import('./albums');

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

/** A server that files albums under one of two words and lists exactly the word it is asked for. */
function serve(shelves: Partial<Record<'dm' | 'channel', unknown[] | number>>): string[] {
	const asked: string[] = [];
	globalThis.fetch = (async (url: RequestInfo | URL) => {
		const word = new URL(String(url), 'http://wabi.test').searchParams.get('scopeType') as 'dm' | 'channel';
		asked.push(word);
		const shelf = shelves[word] ?? [];
		return typeof shelf === 'number' ? Response.json({ error: 'busy' }, { status: shelf }) : Response.json({ albums: shelf });
	}) as typeof fetch;
	return asked;
}
const album = (id: string, updated_at: number) => ({ id, name: id, updated_at });

test("a group's older albums show up beside the new ones, each once, the latest first", async () => {
	const asked = serve({ dm: [album('alb_new', 300), album('alb_both', 100)], channel: [album('alb_old', 200), album('alb_both', 100)] });
	const albums = await listMediaAlbums('token', 'dm', 'group-1');
	expect(asked.sort()).toEqual(['channel', 'dm']);
	expect(albums.map(({ id }) => String(id))).toEqual(['alb_new', 'alb_old', 'alb_both']);
});

test('half an answer is no answer: an album that exists must not look like it is gone', async () => {
	serve({ dm: [album('alb_new', 300)], channel: 503 });
	await expect(listMediaAlbums('token', 'dm', 'group-1')).rejects.toThrow('busy');
});

test('a channel and a private chat between two still take one request', async () => {
	const asked = serve({ dm: [], channel: [] });
	await listMediaAlbums('token', 'dm', 'dm-1');
	await listMediaAlbums('token', 'channel', 'ch_1');
	expect(asked).toEqual(['dm', 'channel']);
});
