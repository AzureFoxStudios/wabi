import { describe, expect, mock, test } from 'bun:test';
import { answersIn, asBlock, editBreaksPoll, hasPoll, isPollMessage, pollAlone, pollBlock, pollIn, pollsAsWords, readPoll, readPollCommand, replacePoll, sameAnswers, storedMessageId, votedOn, withoutPoll } from './block';
import examples from './read-examples.json';
import rules from './rule-examples.json';

// The sanitizer needs a browser, so it steps aside here.
mock.module('dompurify', () => ({ default: { sanitize: (html: string) => html } }));
const { parseMessage } = await import('../markdown');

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

	test('the shared examples', () => {
		for (const example of examples) {
			const got = pollIn(example.text);
			expect(got, example.name).toEqual(example.poll as typeof got);
		}
	});

	// Its votes are taken away from under the message, so a poll that is only found here would hide them (finding 15).
	test('a poll is found where the page draws a card, and nowhere else', () => {
		for (const { name, text } of examples) {
			const drawn = parseMessage(text).replace(/<blockquote>[^]*?<\/blockquote>/g, '').includes('language-poll');
			expect(isPollMessage(text), name).toBe(drawn);
		}
	});

	test('an end without a time zone would be another moment for everybody', () => {
		const ending = (when: string) => readPoll(`When?\n- A\n- B\nends: ${when}`)?.ends;
		expect(ending('2027-01-05T20:00Z')).toBe('2027-01-05T20:00:00.000Z');
		expect(ending('2027-01-05T20:00-05:00')).toBe('2027-01-06T01:00:00.000Z');
		for (const no of ['2027-01-05T20:00', '2027-01-05 20:00Z', '5', 'tomorrow', '']) expect(ending(no)).toBeUndefined();
	});

	test('the words around a poll, without it', () => {
		expect(withoutPoll(`Hey\n\`\`\`poll\n${sample}\n\`\`\`\nThanks!`)).toBe('Hey\n\nThanks!');
		expect(withoutPoll('Hey')).toBe('Hey');
	});

	test('only the signs of its answers belong to a poll', () => {
		expect(answersIn(`\`\`\`poll\n${sample}\n\`\`\``)).toBe(3);
		expect(answersIn('soup')).toBe(0);
	});
});

describe('changing a message with votes', () => {
	const poll = (answers: string[], more = 'one answer', question = 'When?') => `Hey, vote:\n${asBlock(readPoll(`${question}\n${answers.map((one) => `- ${one}`).join('\n')}\n${more}`)!)}`;
	const before = poll(['Friday', 'Saturday']);
	const votes = { '0031-FE0F-20E3': ['user-2'] };
	const voted = { text: before, reactions: votes };

	test('the shared examples: the server refuses the same (ai_polls.rs)', () => {
		for (const { name, before, next, reactions, breaks } of rules.edits) {
			expect(editBreaksPoll({ text: before, reactions: Object.fromEntries(reactions.map((id) => [id, ['user-2']])) }, next), name).toBe(breaks as never);
		}
	});

	test('the answers stay, whoever swaps, adds or takes one away', () => {
		expect(votedOn(votes)).toBe(true);
		for (const next of [poll(['Saturday', 'Friday']), poll(['Friday', 'Saturday', 'Sunday']), poll(['Friday', 'Saturday'], 'several answers'), 'No poll any more', before.replace('- Friday\n', '')]) {
			expect(editBreaksPoll(voted, next), next).toBe('locked');
			expect(editBreaksPoll({ text: before, reactions: { '1F44D': ['user-2'], '0031-FE0F-20E3': [] } }, next), next).toBeNull();
		}
	});

	test('the question, the end and the words around it may change', () => {
		for (const next of [poll(['Friday', 'Saturday'], 'one answer', 'When exactly?'), poll(['Friday', 'Saturday'], 'ends: 2027-01-05T20:00Z'), before.replace('Hey', 'Hello')]) expect(editBreaksPoll(voted, next), next).toBeNull();
	});

	test('a sign somebody put there before is no vote for a poll that comes later', () => {
		expect(editBreaksPoll({ text: 'Dice or cards?', reactions: votes }, before)).toBe('votes_there');
		expect(editBreaksPoll({ text: 'Dice or cards?', reactions: votes }, 'Dice, cards or chess?')).toBeNull();
	});

	test('a poll in place of a message that is not here is not saved blindly', () => {
		expect(editBreaksPoll(undefined, before)).toBe('gone');
		expect(editBreaksPoll(undefined, 'words')).toBeNull();
	});
});
