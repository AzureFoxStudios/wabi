import { describe, expect, test } from 'bun:test';
import { endServerSignIn, signOutSequence } from './endServerSignIn';

const SERVER = 'https://a.example';
const answering = (status: number, log: string[] = []) => async (url: string, init: RequestInit) => {
	log.push(`${init.method} ${url} ${(init.headers as Record<string, string>).Authorization}`);
	return new Response(null, { status });
};

describe('signing out tells the server', () => {
	test('one request to the server of the token, and what its answer means', async () => {
		for (const [status, result] of [[200, 'ended'], [204, 'ended'], [401, 'not-ended'], [500, 'failed']] as const) {
			const log: string[] = [];
			expect(await endServerSignIn(SERVER, 'T', answering(status, log))).toBe(result);
			expect(log).toEqual(['POST https://a.example/api/auth/logout Bearer T']);
		}
		expect(await endServerSignIn(SERVER, 'T', async () => { throw new Error('no network'); })).toBe('failed');
		const log: string[] = [];
		expect(await endServerSignIn(SERVER, null, answering(200, log))).toBe('not-sent');
		expect(await endServerSignIn('', 'T', answering(200, log))).toBe('not-sent');
		expect(log).toEqual([]);
	});

	test('notifications stop first, but never hold it up for ever', async () => {
		const log: string[] = [];
		const run = (unsubscribe: () => Promise<unknown>, sleep?: (ms: number) => Promise<unknown>) =>
			signOutSequence({ server: SERVER, token: 'T', unsubscribe, sleep, fetchImpl: answering(200, log) });
		const never = () => new Promise(() => {});

		expect(await run(async () => { await Promise.resolve(); log.push('unsubscribed'); }, never)).toBe('ended');
		expect(log).toEqual(['unsubscribed', 'POST https://a.example/api/auth/logout Bearer T']);

		// A push delete the server refused is logged by the caller and resolves.
		log.length = 0;
		expect(await run(async () => undefined, never)).toBe('ended');
		expect(await run(async () => { throw new Error('refused'); }, never)).toBe('ended');
		expect(await run(() => { throw new Error('at once'); }, never)).toBe('ended');
		let waited = 0;
		expect(await run(never, async (ms) => { waited = ms; })).toBe('ended');
		expect(waited).toBe(5000);
		expect(log).toHaveLength(4);
	});
});
