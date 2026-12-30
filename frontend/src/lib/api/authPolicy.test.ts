import { afterEach, expect, test } from 'bun:test';
import { getPublicAuthPolicy } from './config';

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });
const answer = (status: number, body: unknown = {}) => { globalThis.fetch = (async () => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })) as unknown as typeof fetch; };

test('"closed" is only what the server said, never a server that did not answer', async () => {
	const at = 'http://policy.example';
	answer(200, { mode: 'closed' });
	expect((await getPublicAuthPolicy(at))?.allowRegister).toBe(false);
	answer(200, { mode: 'open', allowRegister: true });
	expect((await getPublicAuthPolicy(at))?.allowRegister).toBe(true);
	for (const status of [403, 408, 429, 500, 502, 503]) { answer(status); expect(await getPublicAuthPolicy(at)).toBeNull(); }
	globalThis.fetch = (async () => { throw new TypeError('Failed to fetch'); }) as unknown as typeof fetch;
	expect(await getPublicAuthPolicy(at)).toBeNull();
}, 15_000);
