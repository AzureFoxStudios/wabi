import { expect, test } from 'bun:test';
import { fetchUpload } from './fetchSigned';
import { localFileUrl, revokeLocalFileUrl } from './localFiles';

test('a file made in the app is read without the network, until it is let go', async () => {
	const asked: unknown[] = [];
	const deps = { fetch: (async (url: unknown) => { asked.push(url); return new Response('net'); }) as unknown as typeof fetch, sign: async (url: string) => url };
	const url = localFileUrl(new Blob(['drawing'], { type: 'text/plain' }));
	const response = await fetchUpload(url, undefined, deps);
	expect([response.ok, response.headers.get('content-type')?.startsWith('text/plain'), await response.text(), asked]).toEqual([true, true, 'drawing', []]);
	revokeLocalFileUrl(url);
	await fetchUpload(url, undefined, deps);
	expect(asked).toEqual([url]);
});
