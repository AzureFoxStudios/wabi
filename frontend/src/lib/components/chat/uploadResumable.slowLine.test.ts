import { beforeEach, describe, expect, mock, test } from 'bun:test';

// One bar of signal. The server gives a piece 30 seconds, and one that is too large never arrives:
// it answers 408 and keeps nothing of it. A piece can also arrive while its answer gets lost.

// The breaks between tries go by a hundred times faster here.
const clock = globalThis.setTimeout;
(globalThis as { setTimeout: unknown }).setTimeout = (call: () => void, ms = 0) => clock(call, ms / 100);

// A piece that does not arrive in time costs 30 seconds, on the clock that the upload reads.
let later = 0;
const reads = performance.now.bind(performance);
performance.now = () => reads() + later;

let signIn = 'fresh';
let renewals: boolean[] = [];
let refreshToken: string | null = 'kept';
let brokenInits: number[] = [];
/** Whose upload it is comes from the sign-in, so a refused renewal takes it away. */
let realm: string | null = 'realm';
mock.module('$lib/authSession', () => ({ getAuthToken: () => signIn, getGuestSessionId: () => null }));
mock.module('$lib/serverUrl', () => ({ getServerUrl: () => 'https://wabi.test' }));
mock.module('$lib/composerDraftState', () => ({ composerDraftRealm: () => realm }));
mock.module('$lib/groupAccess', () => ({ captureGroupAccess: () => () => true }));
mock.module('$lib/api/authRefresh', () => ({ getRefreshToken: () => refreshToken, tryRefresh: async () => { if (renewals.shift() === false) { if (!refreshToken) realm = null; return false; } signIn = 'fresh'; return true; } }));
(globalThis as { localStorage?: unknown }).localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };

const KIB = 1024;
let fits = Infinity;
let has = 0;
let pieces: number[] = [];
let loseAnswerOf = 0;
let refuseInit = 0;
let completed = 0;
let noWay: Record<string, number> = {};
let restartAfter = 0;
let session = 1;
let inits: Array<string | undefined> = [];

(globalThis as { fetch: unknown }).fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
	const url = new URL(String(input));
	const step = url.pathname.split('/').pop();
	if (init?.signal?.aborted) throw new DOMException('The operation was aborted.', 'AbortError');
	if (noWay[step!] > 0) { noWay[step!] -= 1; throw new TypeError('Failed to fetch'); }
	if (step === 'chunk') {
		// After a restart the server knows nothing of an upload that had begun.
		if (restartAfter && pieces.length === restartAfter) { session += 1; has = 0; restartAfter = 0; }
		if (url.searchParams.get('uploadId') !== `upload-${session}`) return Response.json({ error: 'Internal server error' }, { status: 500 });
		const size = (init?.body as Blob).size;
		pieces.push(size);
		if (size > fits) { later += 30_000; return new Response(null, { status: 408 }); }
		// As the server does it: a piece for another place than the next one is an internal error.
		if (Number(url.searchParams.get('offset')) !== has) return Response.json({ error: 'Internal server error' }, { status: 500 });
		has += size;
		if (pieces.length === loseAnswerOf) throw new TypeError('Failed to fetch');
		return Response.json({ uploadedBytes: has });
	}
	if ((init?.headers as Record<string, string>).Authorization !== 'Bearer fresh') return new Response(null, { status: 401 });
	if (step === 'init' && has > 0 && brokenInits.length) return new Response('{}', { status: brokenInits.shift() });
	if (step === 'init') inits.push(JSON.parse(String(init?.body)).uploadId);
	if (step === 'init') return refuseInit && pieces.length ? Response.json({ error: 'You cannot post here' }, { status: refuseInit }) : Response.json({ uploadId: `upload-${session}`, uploadToken: 't', uploadedBytes: has });
	completed += 1;
	return Response.json({ fileUrl: '/uploads/done' });
};

const { uploadFileResumable } = await import('./uploadResumable');
const photo = (size: number) => new File([new Uint8Array(size)], 'beach.jpg', { type: 'image/jpeg', lastModified: 1 });

describe('a photo on a slow line', () => {
	beforeEach(() => { signIn = 'fresh'; realm = 'realm'; fits = Infinity; has = 0; pieces = []; loseAnswerOf = 0; refuseInit = 0; completed = 0; renewals = []; refreshToken = 'kept'; brokenInits = []; noWay = {}; restartAfter = 0; session = 1; inits = []; });

	test('begins with a piece that one bar can bring in time', async () => {
		await uploadFileResumable(photo(300 * KIB), 'general', () => {});
		expect(pieces[0]).toBeLessThanOrEqual(64 * KIB);
		expect(has).toBe(300 * KIB);
	});

	test('sends smaller pieces when one does not arrive in time', async () => {
		fits = 70 * KIB;
		const shown: number[] = [];
		await uploadFileResumable(photo(400 * KIB), 'general', (percent) => shown.push(percent));
		expect(has).toBe(400 * KIB);
		expect(completed).toBe(1);
		expect(shown.at(-1)).toBe(100);
		expect(shown).toEqual([...shown].sort((a, b) => a - b));
	}, 60_000);

	test('goes on behind a piece whose answer got lost, and sends nothing twice', async () => {
		loseAnswerOf = 1;
		await uploadFileResumable(photo(200 * KIB), 'general', () => {});
		expect(has).toBe(200 * KIB);
		expect(pieces.reduce((sum, size) => sum + size, 0)).toBe(200 * KIB);
	});

	test('a sign-in that ran out on the way does not cost the photo', async () => {
		const upload = uploadFileResumable(photo(100 * KIB), 'general', (percent) => { if (percent === 100) signIn = 'old'; });
		expect((await upload).fileUrl).toBe('/uploads/done');
		expect(completed).toBe(1);
	});

	test('a refusal ends it, in the words of the server', async () => {
		fits = 0;
		refuseInit = 403;
		const outcome = await uploadFileResumable(photo(100 * KIB), 'general', () => {}).then(() => 'finished', (error: Error) => error.message);
		expect(outcome).toBe('You cannot post here');
		expect(pieces).toHaveLength(1);
	});

	test('a renewal of the sign-in that does not get through is tried again', async () => {
		loseAnswerOf = 1;
		renewals = [false, false, true];
		await uploadFileResumable(photo(200 * KIB), 'general', (percent) => { if (percent === 0) signIn = 'old'; });
		expect(renewals).toEqual([]);
		expect(completed).toBe(1);
	});

	test('a sign-in that nothing can renew is said at once', async () => {
		signIn = 'old';
		refreshToken = null;
		renewals = [false];
		const outcome = await uploadFileResumable(photo(100 * KIB), 'general', () => {}).then(() => 'finished', (error: Error) => error.message);
		expect(outcome).toContain('sign in again');
		expect(pieces).toEqual([]);
	});

	test('a server or a host in trouble while it is asked where to go on is asked again', async () => {
		loseAnswerOf = 1;
		brokenInits = [500, 520];
		await uploadFileResumable(photo(200 * KIB), 'general', () => {});
		expect(brokenInits).toEqual([]);
		expect(completed).toBe(1);
	});

	test('no way to the server at the beginning or at the end does not cost the photo either', async () => {
		noWay = { init: 3, complete: 3 };
		await uploadFileResumable(photo(100 * KIB), 'general', () => {});
		expect(has).toBe(100 * KIB);
		expect(completed).toBe(1);
	});

	test('no piece is sent before the server has said where to go on', async () => {
		loseAnswerOf = 1;
		await uploadFileResumable(photo(200 * KIB), 'general', (percent) => { if (percent === 0) noWay = { init: 2 }; });
		expect(pieces.reduce((sum, size) => sum + size, 0)).toBe(200 * KIB);
	});

	test('a server that started again gets the whole photo once more', async () => {
		restartAfter = 1;
		await uploadFileResumable(photo(300 * KIB), 'general', () => {});
		expect(inits).toEqual([undefined, 'upload-1']);
		expect(has).toBe(300 * KIB);
		expect(completed).toBe(1);
	});

	test('Stop also ends a break at once', async () => {
		noWay = { chunk: 7 };
		const stop = new AbortController();
		const upload = uploadFileResumable(photo(100 * KIB), 'general', () => {}, true, undefined, () => true, stop.signal).then(() => 'finished', (error: unknown) => error);
		// By now it is in one of the long breaks (8 or 15 seconds, here 80 or 150 ms).
		await new Promise((resolve) => clock(resolve, 90));
		const from = performance.now();
		stop.abort();
		expect(await upload).toBeInstanceOf(Error);
		expect(performance.now() - from).toBeLessThan(40);
	});

	test('a server that never answers ends it after all the breaks, and the next file waits less', async () => {
		noWay = { chunk: Infinity };
		const send = () => uploadFileResumable(photo(100 * KIB), 'general', () => {}).then(() => 'finished', (error: Error) => error.message);
		expect(await send()).toBe('Failed to fetch');
		expect(inits).toHaveLength(8);
		expect(await send()).toBe('Failed to fetch');
		expect(inits).toHaveLength(12);
	});
});
