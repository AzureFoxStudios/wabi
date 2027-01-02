import { expect, mock, test } from 'bun:test';
import { RequestTimeoutError } from '../apiRequest';

mock.module('$app/environment', () => ({ browser: false, dev: false, building: false, version: '' }));
const { parseApiJson } = await import('./utils');

/** An answer that breaks off, as the requester hands it over: json(), text() and the text() of a copy throw. */
const brokeOff = (type: string) => {
	const stop = async () => { throw new RequestTimeoutError(true); };
	return Object.assign(new Response('{"a":', { headers: { 'Content-Type': type } }), { json: stop, text: stop, clone: () => ({ text: stop }) as unknown as Response });
};

test('an answer that broke off is not the same as an empty one', async () => {
	for (const type of ['application/json', 'text/plain']) await expect(parseApiJson(brokeOff(type))).rejects.toBeInstanceOf(RequestTimeoutError);
});

test('a page in place of data, nothing at all and broken data are still nothing', async () => {
	for (const [type, text] of [['text/html', '<!doctype html>'], ['application/json', ''], ['application/json', '{"a":'], ['text/plain', 'Not found']]) {
		expect(await parseApiJson(new Response(text, { headers: { 'Content-Type': type } }))).toBeNull();
	}
	expect(await parseApiJson(new Response('{"a":1}', { headers: { 'Content-Type': 'text/plain' } }))).toEqual({ a: 1 });
});
