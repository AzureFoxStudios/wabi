import { expect, test } from 'bun:test';
import { troubleOf } from './build';

const no = (status: number, words = '') => Object.assign(new Error(words), { status });
test('what the server says in English becomes one of the page’s own sentences', () => {
	expect(troubleOf('rooms', new TypeError('Failed to fetch')).why).toBe('line');
	expect(troubleOf('rooms', no(503)).why).toBe('line');
	expect(troubleOf('rooms', no(401)).why).toBe('signed_out');
	expect(troubleOf('rules', no(400, 'Invalid password policy')).why).toBe('said');
	expect(troubleOf('account', no(429)).why).toBe('busy');
	expect(troubleOf('account', no(400, 'Password must be at most 72 bytes')).why).toBe('password');
	expect(troubleOf('account', no(400, 'Username contains characters that are not allowed')).why).toBe('name');
	expect(troubleOf('account', no(400, 'Something new')).why).toBe('said');
});
