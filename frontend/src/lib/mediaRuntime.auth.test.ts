/**
 * Owner answer 8: the server names the LiveKit helper only to a signed-in
 * caller who is not a bot. The client must therefore send its account token
 * on the runtime probe, or members and guests lose LiveKit transport.
 */
import { afterEach, expect, mock, test } from 'bun:test';

let token: string | null = 'member-token';
mock.module('$app/environment', () => ({ browser: true }));
mock.module('$lib/authSession', () => ({ getAuthToken: () => token }));
mock.module('./serverUrl', () => ({ getServerUrl: () => 'https://one.example' }));
const { syncMediaRuntimeFromServer } = await import('./mediaRuntime');

const originalFetch = globalThis.fetch;
afterEach(() => {
	globalThis.fetch = originalFetch;
	token = 'member-token';
});

function captureFetch(): Array<Headers> {
	const seen: Array<Headers> = [];
	globalThis.fetch = (async (_url: string, init?: RequestInit) => {
		seen.push(new Headers(init?.headers));
		return new Response(JSON.stringify({ media: { livekit: { configured: true, url: 'wss://sfu.example' } } }));
	}) as unknown as typeof fetch;
	return seen;
}

test('runtime probe sends the signed-in account token', async () => {
	const seen = captureFetch();
	const runtime = await syncMediaRuntimeFromServer();
	expect(runtime?.media?.livekit?.url).toBe('wss://sfu.example');
	expect(seen[0].get('Authorization')).toBe('Bearer member-token');
});

test('runtime probe before sign-in sends no credential', async () => {
	token = null;
	const seen = captureFetch();
	await syncMediaRuntimeFromServer();
	expect(seen[0].has('Authorization')).toBe(false);
});
