import { afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { waitLocale } from 'svelte-i18n';
import { setChatFilterSettings } from '$lib/chatEnhancements';
import { initI18n } from '$lib/i18n';
import { filterOutgoing } from '$lib/outgoingFilter';
import { toasts } from '$lib/toast';
import { asBlock, pollIn, VOTE_IDS, type Poll } from './block';
import { changedWords, filterPoll, firstFields, lockedTo, pollOf } from './form';

const DINNER: Poll = { question: 'What do we eat?', answers: ['Soup', 'Bread'], one: true, ends: null };
const VOTED = { [VOTE_IDS[0]]: ['user-2'] };
beforeAll(async () => { initI18n(); await waitLocale(); });

describe('what stands in the fields', () => {
	const kept = { question: 'Where do we sit?', answers: ['Inside', 'Outside', ''], one: false, ends: 'hour' as const };
	test('what was typed here before, with its question', () => {
		expect(firstFields(null, '', kept)).toEqual(kept);
		expect(firstFields(null, '', null)).toEqual({ question: '', answers: ['', ''], one: true, ends: 'never' });
	});
	test('a question that was typed just now goes before it', () => {
		expect(firstFields(null, 'When?', kept)).toEqual({ ...kept, question: 'When?' });
	});
	test('a poll that is changed stands there alone', () => {
		expect(firstFields(DINNER, '', kept)).toMatchObject({ question: 'What do we eat?', answers: ['Soup', 'Bread'], one: true });
	});
});

describe('the poll the fields make', () => {
	const of = (question: string, answers = ['Soup', ' Bread ', '']) => pollOf({ question, answers, one: true }, null);
	test('blank fields and blanks around the words do not count', () => {
		expect(of(' What do we eat? ')).toEqual(DINNER);
	});
	test('a question that would be read as a setting or an answer is refused for that', () => {
		for (const question of ['Many', 'one', 'Several answers', '- x', 'ends: soon']) expect([question, of(question)]).toEqual([question, 'odd_question']);
	});
	test('something missing is refused for that', () => {
		expect([of(''), of('What?', ['Soup', ' '])]).toEqual(['need_answers', 'need_answers']);
	});
	test('no answer is taken for anything else', () => {
		const answers = ['one', '- x', 'ends: soon', '```', '> quoted'];
		expect(of('Which?', answers)).toMatchObject({ question: 'Which?', answers });
	});
});

describe('the word filter', () => {
	const filter = (words: string) => filterOutgoing(words);
	const on = (terms: string[], mode: 'censor' | 'hide' = 'censor') => setChatFilterSettings({ enabled: true, mode, terms, replacement: '***', applyToOutgoing: true });
	afterEach(() => { setChatFilterSettings({ enabled: false, terms: [] }); toasts.clear(); });

	test('it covers words in the question and the answers, and the poll stays one', () => {
		on(['soup', 'poll', "can't"]);
		const next = filterPoll({ ...DINNER, question: "Is soup fine, or can't we?" }, false, filter) as Poll;
		expect(next.question).not.toMatch(/soup|can't/);
		expect(next.answers[0]).not.toContain('Soup');
		expect(next.answers[1]).toBe('Bread');
		expect(pollIn(asBlock(next))).toEqual(next);
	});
	test('answers that were voted on stay as they are', () => {
		on(['soup']);
		expect(filterPoll(DINNER, true, filter)).toEqual(DINNER);
	});
	test('a cover that makes an answer too long is not sent as plain text', () => {
		const long = { ...DINNER, answers: ['Soup', `${'so '.repeat(26)}on`] };
		expect(filterPoll(long, false, (words) => words.replaceAll('so', '••••'))).toBe('filter_broke');
		expect(filterPoll(DINNER, false, (words) => words.replace('Bread', ''))).toBe('filter_broke');
		expect(filterPoll(DINNER, false, (words) => words.replace('What do we eat?', 'many'))).toBe('filter_broke');
	});
	test('a filter that keeps whole messages back says so once', () => {
		on(['soup'], 'hide');
		expect(filterPoll(DINNER, false, filter)).toBeNull();
		const { current, queued } = toasts.snapshot();
		expect([Boolean(current), queued.length]).toEqual([true, 0]);
	});
});

describe('saving a change', () => {
	const text = `Hey, vote:\n${asBlock(DINNER)}\nUntil eight.`;
	const changed: Poll = { question: 'What do we cook?', answers: ['Bread', 'Soup'], one: false, ends: '2027-01-04T20:00:00.000Z' };
	test('before anybody has voted everything can change', () => {
		expect(lockedTo({ text, reactions: { [VOTE_IDS[0]]: [], '1F44D': ['user-2'] } }, changed)).toEqual(changed);
	});
	test('a vote that came while the form was open keeps the answers', () => {
		expect(lockedTo({ text, reactions: VOTED }, changed)).toEqual({ ...changed, answers: ['Soup', 'Bread'], one: true });
	});
	test('the words around the poll stay', () => {
		const words = changedWords({ text }, changed)!;
		expect(pollIn(words)).toEqual(changed);
		expect(words).toStartWith('Hey, vote:\n');
		expect(words).toEndWith('\nUntil eight.');
	});
	test('nothing is saved over a message that is not here', () => {
		expect([changedWords(undefined, changed), changedWords({ text: '' }, changed), changedWords({ text: 'no poll' }, changed)]).toEqual([null, null, null]);
	});
});
