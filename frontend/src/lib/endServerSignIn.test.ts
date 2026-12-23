import { expect, test } from 'bun:test';
import { endServerSignIn, signOutSequence } from './endServerSignIn';

type Call = { url: string; init: RequestInit };
function server(answer: () => Response | Promise<Response>) {
	const calls: Call[] = [];
	const fetchImpl = (async (url: string, init: RequestInit) => { calls.push({ url, init }); return answer(); }) as unknown as typeof fetch;
	return { calls, fetchImpl };
}
const status = (code: number) => () => new Response('{}', { status: code });
const never = () => new Promise<never>(() => {});
const base = 'https://a.example';

test('asks the server the token belongs to, once, to end this sign-in', async () => {
	const { calls, fetchImpl } = server(status(200));
	expect(await endServerSignIn(base, 'T', fetchImpl)).toBe('ended');
	expect(calls).toHaveLength(1);
	expect(calls[0].url).toBe('https://a.example/api/auth/logout');
	expect(calls[0].init.method).toBe('POST');
	expect((calls[0].init.headers as Record<string, string>).Authorization).toBe('Bearer T');
	// The request outlives a page the person closes right away.
	expect(calls[0].init.keepalive).toBe(true);
});

test('says what the server did, and never throws', async () => {
	for (const [code, result] of [[204, 'ended'], [401, 'not-ended'], [403, 'failed'], [404, 'failed'], [500, 'failed'], [503, 'failed']] as const) {
		expect(await endServerSignIn(base, 'T', server(status(code)).fetchImpl)).toBe(result);
	}
	expect(await endServerSignIn(base, 'T', server(() => { throw new Error('offline'); }).fetchImpl)).toBe('failed');
	const { calls, fetchImpl } = server(status(200));
	for (const [b, t] of [[base, null], [base, ''], ['', 'T']] as const) expect(await endServerSignIn(b, t, fetchImpl)).toBe('not-sent');
	expect(calls).toHaveLength(0);
});

test('gives up on a server that never answers', async () => {
	const fetchImpl = ((_url: string, init: RequestInit) => new Promise((_, reject) => init.signal!.addEventListener('abort', () => reject(new Error('aborted'))))) as unknown as typeof fetch;
	expect(await endServerSignIn(base, 'T', fetchImpl, 5)).toBe('failed');
});

test('the push subscription goes first, while the token still works', async () => {
	const order: string[] = [];
	let done!: () => void;
	const fetchImpl = (async () => { order.push('logout'); return new Response('{}'); }) as unknown as typeof fetch;
	const result = signOutSequence({ base, token: 'T', fetchImpl, sleep: never, unsubscribe: () => new Promise<void>((resolve) => { done = () => { order.push('push'); resolve(); }; }) });
	await Promise.resolve();
	expect(order).toEqual([]);
	done();
	expect(await result).toBe('ended');
	expect(order).toEqual(['push', 'logout']);
});

test('a push step that hangs, fails or throws does not keep the sign-in alive', async () => {
	for (const unsubscribe of [never, () => Promise.reject(new Error('no')), () => { throw new Error('no'); }]) {
		const waits: number[] = [];
		const { calls, fetchImpl } = server(status(200));
		const sleep = async (ms: number) => { waits.push(ms); };
		expect(await signOutSequence({ base, token: 'captured', fetchImpl, sleep, unsubscribe })).toBe('ended');
		expect(waits).toEqual([5000]);
		expect(calls).toHaveLength(1);
		expect((calls[0].init.headers as Record<string, string>).Authorization).toBe('Bearer captured');
	}
});

test('a page that is closed while waiting asks at once', async () => {
	const { calls, fetchImpl } = server(status(200));
	let close!: () => void;
	const result = signOutSequence({ base, token: 'T', fetchImpl, sleep: never, unsubscribe: never, leaving: new Promise<void>((resolve) => { close = resolve; }) });
	expect(calls).toHaveLength(0);
	close();
	expect(await result).toBe('ended');
	expect(calls).toHaveLength(1);
});
