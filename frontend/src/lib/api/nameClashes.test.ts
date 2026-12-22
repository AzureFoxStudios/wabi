import { afterEach, expect, test } from 'bun:test';
import { listNameClashes } from './admin';

const real = globalThis.fetch;
afterEach(() => { globalThis.fetch = real; });

test('the look-alike list asks with the token, and a refusal is an error, never an empty list', async () => {
	const seen: any[] = [];
	const answer = (status: number, body: unknown) => {
		globalThis.fetch = (async (url: any, init: any) => { seen.push([String(url), init]); return new Response(JSON.stringify(body), { status }); }) as typeof fetch;
	};
	const groups = [{ accounts: [{ userId: 1, username: 'a', handle: null, isActive: true }] }];
	answer(200, { groups });
	expect(await listNameClashes('secret')).toEqual(groups);
	expect(seen[0][0]).toEndWith('/api/admin/users/name-clashes');
	expect(seen[0][1].method).toBe('GET');
	expect(new Headers(seen[0][1].headers).get('authorization')).toBe('Bearer secret');
	answer(403, { error: 'no' });
	expect(listNameClashes('secret')).rejects.toThrow();
	answer(200, {});
	expect(listNameClashes('secret')).rejects.toThrow();
});
