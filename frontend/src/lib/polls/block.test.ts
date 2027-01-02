import { describe, expect, test } from 'bun:test';
import { asBlock, hasPoll, isPollMessage, nextPollTick, pollAlone, pollBlock, pollIn, pollsAsWords, readPoll, readPollCommand, replacePoll, sameAnswers, storedMessageId } from './block';
import examples from './read-examples.json';

const sample = `When do we play?
- Friday, 21:00
- Saturday, 20:00
- I can't either day
one answer
ends: 2027-01-04T20:00:00.000Z`;

describe('reading a poll', () => {
	test('a proper poll', () => {
		expect(readPoll(sample)).toEqual({
			question: 'When do we play?',
			answers: ['Friday, 21:00', 'Saturday, 20:00', "I can't either day"],
			one: true,
			ends: '2027-01-04T20:00:00.000Z'
		});
	});

	test('several answers, and never ending', () => {
		expect(readPoll('Pick some\n- A\n- B\nseveral answers')).toMatchObject({ one: false, ends: null });
	});

	test('one answer, eleven, or no question stays ordinary text', () => {
		expect(readPoll('Only this\n- A')).toBeNull();
		expect(readPoll(`Q\n${Array.from({ length: 11 }, (_, i) => `- ${i}`).join('\n')}`)).toBeNull();
		expect(readPoll('- A\n- B')).toBeNull();
		expect(pollBlock('poll', 'Only this\n- A')).toBe(false);
		expect(pollBlock('javascript', sample)).toBe(false);
	});

	test('writing it back', () => {
		const poll = readPoll(sample)!;
		expect(readPoll(asBlock(poll).replace(/^```poll\n/, '').replace(/\n```$/, ''))).toEqual(poll);
	});

	test('a quote is not a poll to vote in', () => {
		const quoted = `> \`\`\`poll\n> When do we play?\n> - Friday\n> - Saturday\n> \`\`\``;
		expect(hasPoll(quoted)).toBe(true);
		expect(pollIn(quoted)).toBeNull();
		expect(isPollMessage(`\`\`\`poll\n${sample}\n\`\`\``)).toBe(true);
	});

	test('previews say the question', () => {
		expect(pollsAsWords(`Look:\n\`\`\`poll\n${sample}\n\`\`\``)).toBe('Look:\nPoll: When do we play?');
	});

	test('the same answers keep the votes', () => {
		const a = readPoll(sample)!;
		expect(sameAnswers(a, { ...a, question: 'When?' })).toBe(true);
		expect(sameAnswers(a, { ...a, answers: [...a.answers, 'Sunday'] })).toBe(false);
	});

	test('the words around a poll stay when it is changed', () => {
		const text = `Hey all, please vote:\n\`\`\`poll\n${sample}\n\`\`\`\nThanks!`;
		const next = replacePoll(text, { ...readPoll(sample)!, question: 'When?' });
		expect(next.startsWith('Hey all, please vote:\n')).toBe(true);
		expect(next.endsWith('\nThanks!')).toBe(true);
		expect(pollIn(next)?.question).toBe('When?');
		expect(pollAlone(text)).toBe(false);
		expect(pollAlone(`\`\`\`poll\n${sample}\n\`\`\``)).toBe(true);
	});

	test('/poll keeps the words after it', () => {
		expect(readPollCommand('/poll Where do we eat?')).toEqual({ question: 'Where do we eat?' });
		expect(readPollCommand('/poll')).toEqual({ question: '' });
		expect(readPollCommand('hello')).toBeNull();
	});

	test('an optimistic id is not ready to vote', () => {
		expect(storedMessageId('optimistic:garden:1:a')).toBe(false);
		expect(storedMessageId('msg_12')).toBe(true);
	});

	test('the clock ticks at the end, and not past a day', () => {
		const now = Date.parse('2027-01-04T19:00:00.000Z');
		expect(nextPollTick('2027-01-04T19:00:10.000Z', now)).toBe(10_000);
		expect(nextPollTick(null, now)).toBeLessThanOrEqual(24 * 60 * 60 * 1000);
	});

	test('the shared examples', () => {
		for (const example of examples) {
			const got = pollIn(example.text);
			if (!example.poll) expect(got, example.name).toBeNull();
			else expect(got, example.name).toMatchObject(example.poll);
		}
	});
});
