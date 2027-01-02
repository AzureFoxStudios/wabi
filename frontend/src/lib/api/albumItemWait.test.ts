import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { RequestTimeoutError } from '../apiRequest';

// Adding a picture to an album waits while the server is asked too fast. The wait must not carry a
// sign-in to another server, and Stop must end it.

let server = 'https://a.test';
let account = 1;
let sent: string[] = [];
let status = 429;
/** An answer begins and never ends, unless somebody stops it. */
let hangs = false;
/** What the real `fetchWithTimeout` does with such an answer after a minute of silence. */
let givesUp = false;
mock.module('./utils', () => ({
	getApiBase: () => server,
	safeJsonParse: (response: Response) => response.json(),
	fetchWithTimeout: async (url: string, { headers, signal }: { headers: Record<string, string>; signal?: AbortSignal }) => {
		sent.push(`${url} ${headers.Authorization}`);
		if (hangs) return new Response(new ReadableStream({ start: (way) => {
			signal?.addEventListener('abort', () => way.error(signal.reason));
			if (givesUp) setTimeout(() => way.error(new RequestTimeoutError(true)), 20);
		} }));
		return Response.json({ item: { id: 'item_1' }, album: { id: 5 }, items: [] }, { status });
	}
}));
mock.module('./channelAccess', () => ({ fetchChannel: async () => Response.json({}) }));
// The key of this window says whose it is. The number the browser keeps is that of whoever signed in last, in any window.
mock.module('../authSession', () => ({ getAuthToken: () => `key.${btoa(JSON.stringify({ sub: String(account) }))}.end`, getStoredDbUserId: () => sent.length }));
const { addMediaAlbumItem, deleteMediaAlbumItem, listMediaAlbumItems, setMediaAlbumItemSpoiler, setMediaAlbumItemWords } = await import('./albums');
const picture = { attachmentUrl: '/uploads/private.png', attachmentName: 'private.png' };
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const outcome = (work: Promise<unknown>) => work.then(() => 'added', (error: Error) => error.message);

describe('waiting to add a picture to an album', () => {
	beforeEach(() => { server = 'https://a.test'; account = 1; sent = []; status = 429; hangs = givesUp = false; });

	test('goes on when the server has time', async () => {
		const work = outcome(addMediaAlbumItem('A', 5, picture));
		await pause(50);
		status = 200;
		expect(await work).toBe('added');
		expect(sent).toHaveLength(2);
	});

	for (const [what, change] of [['server', () => { server = 'https://b.test'; }], ['account', () => { account = 2; }]] as const) {
		test(`ends when the ${what} changed, and sends nothing more`, async () => {
			const work = outcome(addMediaAlbumItem('A', 5, picture));
			await pause(50);
			change();
			expect(await work).toBe('Upload context changed');
			expect(sent).toEqual(['https://a.test/api/albums/5/items Bearer A']);
		});
	}

	test('looking, covering, changing words and taking out wait like that for an upload, and elsewhere the first answer counts', async () => {
		const works = (wanted?: { signal?: AbortSignal }) => [
			listMediaAlbumItems('A', 5, 500, wanted), setMediaAlbumItemSpoiler('A', 5, 1, true, wanted),
			setMediaAlbumItemWords('A', 5, 1, { name: 'lake', caption: null }, wanted), deleteMediaAlbumItem('A', 5, 1, wanted)
		].map(outcome);
		const waiting = Promise.all(works({}));
		await pause(50);
		const left = Promise.all(works({ signal: AbortSignal.abort() }));
		const first = await Promise.all(works());
		expect([first.includes('added'), sent.length]).toEqual([false, 8]);
		status = 200;
		expect(await waiting).toEqual(['added', 'added', 'added', 'added']);
		expect(await left).toEqual(Array(4).fill('Upload context changed'));
		expect(sent).toHaveLength(12);
	});

	test('an answer that begins and never ends is not waited for without an end, and Stop ends a question at once', async () => {
		hangs = true;
		givesUp = true;
		expect(await Promise.all([addMediaAlbumItem('A', 5, picture), listMediaAlbumItems('A', 5)].map(outcome))).toEqual(Array(2).fill(new RequestTimeoutError(true).message));
		givesUp = false;
		const stop = new AbortController();
		const work = outcome(listMediaAlbumItems('A', 5, 500, { signal: stop.signal }));
		await pause(20);
		stop.abort();
		expect(await work).toBe('Failed to list media album items');
	});

	test('Stop ends it at once', async () => {
		const stop = new AbortController();
		const work = outcome(addMediaAlbumItem('A', 5, picture, { signal: stop.signal }));
		await pause(50);
		const from = Date.now();
		stop.abort();
		expect(await work).toBe('Upload context changed');
		expect(Date.now() - from).toBeLessThan(300);
		expect(sent).toHaveLength(1);
	});
});
