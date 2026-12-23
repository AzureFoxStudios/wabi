import { beforeEach, describe, expect, mock, test } from 'bun:test';

// A person adds sixty small pictures at once on a fast network. The server answers ten requests
// of a kind a second, and twenty in a burst; the rest get 429. No picture may be lost over that.

mock.module('$lib/authSession', () => ({ getAuthToken: () => 'test-token', getGuestSessionId: () => null }));
mock.module('$lib/serverUrl', () => ({ getServerUrl: () => 'https://wabi.test' }));
mock.module('$lib/composerDraftState', () => ({ composerDraftRealm: () => 'realm' }));
mock.module('$lib/groupAccess', () => ({ captureGroupAccess: () => () => true }));
(globalThis as { localStorage?: unknown }).localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };

const RATE = 10;
const BURST = 20;
let left = new Map<string, { places: number; at: number }>();
let refused = 0;
let finished: string[] = [];
let closed = false;

function admitted(route: string): boolean {
	const now = Date.now();
	const bucket = left.get(route) ?? { places: BURST, at: now };
	bucket.places = Math.min(BURST, bucket.places + ((now - bucket.at) / 1000) * RATE);
	bucket.at = now;
	left.set(route, bucket);
	if (closed || bucket.places < 1) return false;
	bucket.places -= 1;
	return true;
}

(globalThis as { fetch: unknown }).fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
	const url = new URL(String(input));
	const route = url.pathname.split('/').pop()!;
	if (!admitted(route)) {
		refused += 1;
		return Response.json({ error: 'Rate limit exceeded. Please slow down.' }, { status: 429 });
	}
	if (route === 'init') return Response.json({ uploadId: JSON.parse(String(init?.body)).fileName, uploadToken: 't', uploadedBytes: 0 });
	if (route === 'chunk') return Response.json({ uploadedBytes: (init?.body as Blob).size });
	const { uploadId } = JSON.parse(String(init?.body));
	finished.push(uploadId);
	return Response.json({ fileUrl: `/uploads/${uploadId}` });
};

const { uploadFileResumable } = await import('./uploadResumable');
const picture = (n: number) => new File([new Uint8Array(500)], `${n}.png`, { type: 'image/png', lastModified: 1 });

describe('a server that is asked too fast', () => {
	beforeEach(() => { left = new Map(); refused = 0; finished = []; closed = false; });

	test('sixty pictures in a row all arrive, once and in order', async () => {
		const urls: string[] = [];
		for (let n = 0; n < 60; n += 1) urls.push((await uploadFileResumable(picture(n), 'general', () => {})).fileUrl);
		expect(refused).toBeGreaterThan(0);
		expect(urls).toEqual(Array.from({ length: 60 }, (_, n) => `/uploads/${n}.png`));
		expect(finished).toHaveLength(60);
	}, 30_000);

	test('Stop also ends an upload that is waiting', async () => {
		closed = true;
		const stop = new AbortController();
		const outcome = uploadFileResumable(picture(1), 'general', () => {}, true, undefined, () => true, stop.signal).then(() => 'finished', (error: unknown) => error);
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(refused).toBe(1);
		const from = Date.now();
		stop.abort();
		expect(await outcome).toBeInstanceOf(Error);
		expect(Date.now() - from).toBeLessThan(300);
		expect(refused).toBe(1);
	});
});
