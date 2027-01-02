import { expect, mock, test } from 'bun:test';

// Somebody loses their place in a room while a file is on its way there. The upload's own pass has run
// out by then, and the server gives no new one: that is its answer, and asking again does not change it.

mock.module('$lib/authSession', () => ({ getAuthToken: () => 'test-token', getGuestSessionId: () => null }));
mock.module('$lib/serverUrl', () => ({ getServerUrl: () => 'https://wabi.test' }));
mock.module('$lib/composerDraftState', () => ({ composerDraftRealm: () => 'realm' }));
mock.module('$lib/groupAccess', () => ({ captureGroupAccess: () => () => true }));
// The sign-in itself is fine, so there is nothing to renew.
mock.module('$lib/api/authRefresh', () => ({ getRefreshToken: () => 'kept', tryRefresh: async () => false }));

let asked: string[] = [];
let renewals: Array<() => Response> = [];
(globalThis as { fetch: unknown }).fetch = async (input: RequestInfo | URL) => {
	const step = new URL(String(input)).pathname.split('/').pop()!;
	asked.push(step);
	if (step === 'chunk') return new Response(null, { status: 403 });
	if (asked.length === 1) return Response.json({ uploadId: 'u', uploadToken: 't', uploadedBytes: 0 });
	return renewals.shift()!();
};
const { uploadFileResumable } = await import('./uploadResumable');
const send = () => uploadFileResumable(new File(['picture'], 'a.png', { type: 'image/png' }), 'general', () => {}, false).catch((error: unknown) => error);

test('a refused renewal ends the upload at once, in the words of the server', async () => {
	asked = [];
	renewals = [() => Response.json({ error: 'You cannot post here' }, { status: 403 })];
	expect(await send()).toMatchObject({ status: 403, message: 'You cannot post here' });
	expect(asked).toEqual(['init', 'chunk', 'init']);
});

test('a renewal that only failed is asked for again, without the piece', async () => {
	asked = [];
	renewals = [() => new Response(null, { status: 502 }), () => Response.json({ error: 'You cannot post here' }, { status: 403 })];
	expect(await send()).toMatchObject({ status: 403 });
	expect(asked).toEqual(['init', 'chunk', 'init', 'init']);
});

test('a server without room is asked once, and says so in words', async () => {
	asked = [];
	renewals = [() => Response.json({ code: 'server_full', error: 'This server has no room left for this. Tell whoever runs it' }, { status: 507 })];
	expect(await send()).toMatchObject({ status: 507, message: expect.stringContaining('no room left') });
	expect(asked).toEqual(['init', 'chunk', 'init']);
});
