import { beforeEach, describe, expect, mock, test } from 'bun:test';

// The composer's Stop aborts the upload through an AbortSignal. Stopping must cancel the request
// in flight without retrying it, and must keep the resume hint so uploading the same file again
// continues from the bytes the server already holds.

mock.module('$lib/authSession', () => ({ getAuthToken: () => 'test-token', getGuestSessionId: () => null }));
mock.module('$lib/serverUrl', () => ({ getServerUrl: () => 'https://wabi.test' }));
mock.module('$lib/composerDraftState', () => ({ composerDraftRealm: () => 'realm' }));
mock.module('$lib/groupAccess', () => ({ captureGroupAccess: () => () => true }));

const MIB = 1024 * 1024;
/** An upload begins with a small piece. */
const FIRST = 64 * 1024;
const stored = new Map<string, string>();
(globalThis as { localStorage?: unknown }).localStorage = {
	getItem: (key: string) => stored.get(key) ?? null,
	setItem: (key: string, value: string) => void stored.set(key, String(value)),
	removeItem: (key: string) => void stored.delete(key)
};

let serverBytes = 0;
let inits: Array<{ uploadId?: string }> = [];
let chunkOffsets: number[] = [];
let signals: Array<AbortSignal | null | undefined> = [];
let duringChunk: ((request: number) => void) | null = null;

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
const aborted = () => new DOMException('The operation was aborted.', 'AbortError');

(globalThis as { fetch: unknown }).fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
	const url = String(input);
	signals.push(init?.signal);
	if (init?.signal?.aborted) throw aborted();
	if (url.endsWith('/api/upload/resumable/init')) {
		const body = JSON.parse(String(init?.body)) as { uploadId?: string };
		inits.push(body);
		return json({ uploadId: body.uploadId ?? 'upload-1', uploadToken: 'token-1', uploadedBytes: serverBytes });
	}
	if (url.includes('/api/upload/resumable/chunk')) {
		chunkOffsets.push(Number(new URL(url).searchParams.get('offset')));
		duringChunk?.(chunkOffsets.length);
		// A real fetch rejects when its signal aborts while the request is in flight.
		if (init?.signal?.aborted) throw aborted();
		serverBytes += (init?.body as Blob).size;
		return json({ uploadedBytes: serverBytes });
	}
	if (url.endsWith('/api/upload/resumable/complete')) return json({ fileUrl: '/uploads/done' });
	throw new Error(`unexpected request ${url}`);
};

const { uploadFileResumable } = await import('./uploadResumable');

const file = new File([new Uint8Array(3 * MIB)], 'recording.bin', { type: 'application/octet-stream', lastModified: 1 });

async function uploadAndStopDuringSecondChunk(resume: Parameters<typeof uploadFileResumable>[3] = true) {
	const stop = new AbortController();
	duringChunk = (request) => { if (request === 2) stop.abort(); };
	const progress: number[] = [];
	const outcome = await uploadFileResumable(file, 'general', (pct) => progress.push(Math.round(pct)), resume, undefined, () => true, stop.signal)
		.then(() => 'finished', (error: unknown) => error);
	duringChunk = null;
	return { outcome, progress, stop };
}

describe('stopping a resumable upload', () => {
	beforeEach(() => {
		stored.clear();
		serverBytes = 0;
		inits = [];
		chunkOffsets = [];
		signals = [];
		duringChunk = null;
	});

	test('Stop cancels the request in flight and ends the upload without retrying it', async () => {
		const { outcome, stop } = await uploadAndStopDuringSecondChunk();
		expect(outcome).toBeInstanceOf(Error);
		// One chunk landed; the second was cancelled and is not sent again (a failed chunk would be retried).
		expect(chunkOffsets).toEqual([0, FIRST]);
		expect(serverBytes).toBe(FIRST);
		// Every request carried the signal, so Stop reaches whichever one is in flight.
		expect(signals.length).toBe(3);
		expect(signals.every((signal) => signal === stop.signal)).toBe(true);
	});

	test('uploading the same file again continues from the bytes the server holds', async () => {
		await uploadAndStopDuringSecondChunk();
		const held = serverBytes;
		expect(held).toBeGreaterThan(0);
		expect([...stored.values()]).toEqual(['upload-1']);
		chunkOffsets = [];
		signals = [];

		const result = await uploadFileResumable(file, 'general', () => {});
		expect(inits.map((init) => init.uploadId)).toEqual([undefined, 'upload-1']);
		expect(chunkOffsets[0]).toBe(held);
		expect(serverBytes).toBe(3 * MIB);
		expect(result.fileUrl).toBe('/uploads/done');
		expect(stored.size).toBe(0);
		// An upload started without a Stop sends no signal: its requests are as they were before.
		expect(signals.every((signal) => signal === undefined)).toBe(true);
	});

	test('one whose number is held in memory goes on the same way, and nothing about it is written on the device', async () => {
		const held: { uploadId?: string } = {};
		await uploadAndStopDuringSecondChunk(held);
		expect([held.uploadId, stored.size]).toEqual(['upload-1', 0]);
		const arrived = serverBytes;
		expect(arrived).toBeGreaterThan(0);
		chunkOffsets = [];
		await uploadFileResumable(file, 'general', () => {}, held);
		expect(inits.map((init) => init.uploadId)).toEqual([undefined, 'upload-1']);
		expect([chunkOffsets[0], serverBytes, stored.size]).toEqual([arrived, 3 * MIB, 0]);
	});

	test('a signal that is already stopped sends nothing', async () => {
		const stop = new AbortController();
		stop.abort();
		const outcome = await uploadFileResumable(file, 'general', () => {}, true, undefined, () => true, stop.signal).then(() => 'finished', (error: unknown) => error);
		expect(outcome).toBeInstanceOf(Error);
		expect(signals).toEqual([]);
	});
});
