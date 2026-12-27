import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');

test('the line is there in every language', () => {
	const [en, es, th] = ['en', 'es', 'th'].map((name) => JSON.parse(read(`../i18n/locales/${name}.json`)).rb.role_opens);
	expect(es && th).toBeTruthy();
	expect(es).not.toBe(en);
	expect(th).not.toBe(en);
});
