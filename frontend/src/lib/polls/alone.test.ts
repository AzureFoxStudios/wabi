import { expect, test } from 'bun:test';
import { partWithPoll, pollAside } from './alone';
import { asBlock } from './block';

const block = (question: string) => asBlock({ question, answers: ['Yes', 'No'], one: true, ends: null });
const source = (question: string) => block(question).split('\n').slice(1, -1).join('\n');

test('the poll beside the words, and the words without it', () => {
	const { poll, rest } = pollAside(`Hey\n${block('Soup?')}\n${block('Bread?')}`);
	expect(poll).toBe(source('Soup?'));
	expect(rest).toBe(`Hey\n\n${block('Bread?')}`);
	expect(pollAside('Hey')).toEqual({ poll: '', rest: 'Hey' });
});

test('one under a cover is not told of', () => {
	const text = `Look ||\n${block('Soup?')}\n||`;
	expect(pollAside(text)).toEqual({ poll: '', rest: text });
});

test('only the part that holds the first poll takes votes', () => {
	const parts = ['Hello', `Well: \n${block('Soup?')}`, block('Bread?')];
	expect([partWithPoll(parts, source('Soup?')), partWithPoll(parts, source('Cake?')), partWithPoll(parts, '')]).toEqual([1, -1, -1]);
});
