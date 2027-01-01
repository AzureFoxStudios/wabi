import { beforeAll, describe, expect, test } from 'bun:test';
import { RequestTimeoutError } from '../apiRequest';
import { initI18n } from '../i18n';
import en from '../i18n/locales/en.json';
import { addMessages } from 'svelte-i18n';
import { ArrivedBefore, idOf, linesProblem, sameWords, sendChange, sendNew, whyNot, WorkflowError } from './projectRefusal';

beforeAll(() => { initI18n(); addMessages('en', en); });
const conflict = () => Promise.reject(new WorkflowError(409));
const own = { changed: 'CHANGED', failed: 'FAILED', notAllowed: 'NO' };

describe('why something was not saved', () => {
	test('the server\'s reason is said, and nothing untrue instead of it', () => {
		const said = (status: number, answer: object | null) => whyNot(new WorkflowError(status, answer), own);
		expect(said(403, { error: 'You are muted in this channel.', code: 'muted' })).toContain('muted here');
		expect(said(403, { error: 'x', code: 'timed_out', until: '2027-01-02T10:00:00Z' })).toMatch(/until .*2027/);
		expect(said(403, { error: 'x', code: 'timed_out', until: null })).toContain('admin');
		expect(said(403, { error: "Read and acknowledge this server's current rules before posting" })).toContain('new rules');
		expect(said(400, { error: 'This project has 50 automations already; delete one first' })).toBe('This project has 50 automations already; delete one first');
		expect(said(429, { error: 'x', code: 'too_much_written' })).toContain('last hour');
		expect(said(403, null)).toBe('NO');
		expect(said(400, null)).toBe('FAILED');
		expect(said(409, { error: 'x' })).toBe('CHANGED');
		expect(said(409, { error: 'This card is offered already' })).toContain('offered already');
		expect(said(409, { error: 'This form was closed, because the person who opened it is not here any more' })).toContain('form is closed');
		expect(said(500, { error: 'Internal server error' })).toBe('FAILED');
	});
	test('no answer is not the same as a refusal', () => {
		expect(whyNot(new RequestTimeoutError(), own)).toContain('didn’t answer');
		expect(whyNot(new TypeError('Failed to fetch'), own)).toContain('didn’t answer');
		expect(whyNot(new ArrivedBefore(), own)).toContain('did arrive');
	});
});

describe('an answer that got lost', () => {
	const used = () => Promise.reject(new WorkflowError(409, { error: 'This operationId was used for another card' }));
	const not = () => false;
	test('newer words go into what arrived the first time', async () => {
		const got = await sendNew<{ text: string }>(true, used, async () => ({ text: 'old' }), not, async () => ({ text: 'new' }));
		expect(got.text).toBe('new');
	});
	test('what holds these words already is the answer', async () => {
		const got = await sendNew<{ text: string }>(false, used, async () => ({ text: 'same' }), (there) => there.text === 'same', async () => { throw new Error('not again'); });
		expect(got.text).toBe('same');
	});
	test('words typed over a draft from before never take the place of what arrived', async () => {
		await expect(sendNew(false, used, async () => ({}), not, async () => ({}))).rejects.toBeInstanceOf(ArrivedBefore);
	});
	test('what somebody else has been at stays as it is, and so does a number of something gone', async () => {
		await expect(sendNew(true, used, async () => ({}), not, async () => null)).rejects.toBeInstanceOf(ArrivedBefore);
		await expect(sendNew(true, used, async () => undefined, not, async () => null)).rejects.toBeInstanceOf(ArrivedBefore);
	});
	test('a real conflict stays one, and other errors pass', async () => {
		await expect(sendNew(true, conflict, async () => undefined, not, async () => null)).rejects.toMatchObject({ status: 409 });
		await expect(sendNew(true, () => Promise.reject(new WorkflowError(403)), async () => ({}), not, async () => ({}))).rejects.toMatchObject({ status: 403 });
		await expect(sendChange(conflict, async () => ({ mine: false }), (now) => now.mine)).rejects.toMatchObject({ status: 409 });
	});
	test('a change that is there already counts as saved', async () => {
		expect(await sendChange(conflict, async () => ({ mine: true }), (now) => now.mine)).toEqual({ mine: true });
	});
	test('the server\'s names and words are compared as they are', () => {
		expect(idOf('task', 'AB0f0000-0000-4000-8000-000000000001')).toBe('task_ab0f0000000040008000000000000001');
		expect(sameWords({ a: 1, b: null }, { a: 1 })).toBe(true);
		expect(sameWords([{ a: 1 }], [{ a: 2 }])).toBe(false);
		expect(sameWords([], null)).toBe(false);
	});
});

test('which line is too long', () => {
	expect(linesProblem('short\n\n' + 'x'.repeat(201), 200)).toContain('Line 3');
	expect(linesProblem('ö'.repeat(200), 200)).toBe('');
	expect(linesProblem('x'.repeat(201), 200, ['x'.repeat(201)])).toBe('');
});
