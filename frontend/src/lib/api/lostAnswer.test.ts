import { afterEach, expect, mock, test } from 'bun:test';

mock.module('$app/environment', () => ({ browser: false, dev: false, building: false }));
const { keepPlace, register } = await import('./auth');
const { accountMaker, noAnswer } = await import('../signingIn');

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });
const answer = (status: number, body: string) => { globalThis.fetch = (async () => new Response(body, { status })) as unknown as typeof fetch; };
const failure = (asked: Promise<unknown>) => asked.then(() => { throw new Error('it was refused'); }, (error: unknown) => error);

test('whoever gave up waiting for the server says nothing about the account', async () => {
	for (const [status, body] of [[408, ''], [408, '{"error":"Request timed out"}'], [502, '<html>'], [504, '']] as const) {
		answer(status, body);
		expect(noAnswer(await failure(register('Nora', 'a long password')))).toBe(true);
		expect(noAnswer(await failure(keepPlace('a long password')))).toBe(true);
	}
	for (const [status, body] of [[400, '{"error":"Username already taken"}'], [409, '{"error":"This place is kept already"}'], [503, '{"error":"Wait a minute"}']] as const) {
		answer(status, body);
		expect(await failure(register('Nora', 'a long password'))).toMatchObject({ status });
		expect(await failure(keepPlace('a long password'))).toMatchObject({ status });
	}
});

test('after "took too long" the next press signs in, and nobody hears that their own name is taken', async () => {
	const lost = { name: null as string | null }, account = { accessToken: 'token' } as never;
	const ask = { register: () => register('Nora', 'a long password'), login: async () => account };
	answer(408, '');
	await failure(accountMaker(ask, lost, 'nora'));
	answer(400, '{"error":"Username already taken"}');
	expect(await accountMaker(ask, lost, 'nora')).toBe(account);
});
