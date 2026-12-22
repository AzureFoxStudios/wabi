import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tailcatRegisterErrorKey } from './tailcatRegisterError';

const tail = (code: string) => JSON.parse(readFileSync(join(import.meta.dir, `i18n/locales/${code}.json`), 'utf8')).tail;

test('only 409 means that another account holds this key', () => {
	expect(tailcatRegisterErrorKey(409)).toBe('tail.err_key_held');
	for (const status of [400, 403, 500, undefined]) expect(tailcatRegisterErrorKey(status)).toBe('tail.err_register');
});
test('the English sentence is the server\'s own, and every language has one', () => {
	const server = readFileSync(join(import.meta.dir, '../../../core/addons/tailcat/backend/src/lib.rs'), 'utf8')
		.match(/DEVICE_KEY_HELD: &str = "([^"]+)"/)?.[1];
	expect(server).toBeTruthy();
	expect(tail('en').err_key_held).toBe(server);
	for (const code of ['es', 'th']) {
		expect(tail(code).err_key_held).toBeTruthy();
		expect(tail(code).err_key_held).not.toBe(server);
	}
});
test('a refused request carries its status to the card', async () => {
	const { mock } = await import('bun:test');
	mock.module('./api/utils', () => ({
		getApiBase: () => '',
		fetchWithTimeout: async () => new Response('{"error":"held"}', { status: 409 }),
		safeJsonParse: (res: Response) => res.json()
	}));
	const { registerTailcatKey, TailcatApiError } = await import('./api/tailcat');
	const error = await registerTailcatKey('t', 'k').then(() => null, (e) => e);
	expect(error).toBeInstanceOf(TailcatApiError);
	expect(error.status).toBe(409);
});
