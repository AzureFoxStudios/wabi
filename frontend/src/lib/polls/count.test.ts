import { describe, expect, test } from 'bun:test';
import { readPoll } from './block';
import { afterPress, countVotes, countVoter, isPollVote, picksOf, signsOf, voteId, voteIndex, votesOf, withVotes } from './count';
import examples from './count-examples.json';

const poll = readPoll('When?\n- Friday\n- Saturday\n- Sunday\none answer')!;
const many = readPoll('Pick\n- A\n- B\n- C\nseveral answers')!;

describe('counting votes', () => {
	test('keycaps by id or by the sign itself', () => {
		expect(voteIndex('0031-FE0F-20E3')).toBe(0);
		expect(voteIndex('0031-20E3')).toBe(0);
		expect(voteIndex('1️⃣')).toBe(0);
		expect(voteIndex('1F51F')).toBe(9);
		expect(voteId(0)).toBe('0031-FE0F-20E3');
		expect(isPollVote('👍')).toBe(false);
	});

	test('one answer, and a second vote from the same person keeps the first by number', () => {
		const tally = countVotes(poll, {
			'0031-FE0F-20E3': ['user-1', 'user-2'],
			'0032-FE0F-20E3': ['user-1', 'user-3']
		});
		expect(tally.counts).toEqual([2, 1, 0]);
		expect(tally.total).toBe(3);
		expect(tally.voters[0]).toEqual(['user-1', 'user-2']);
	});

	test('several answers count each pick', () => {
		const tally = countVotes(many, {
			'0031-FE0F-20E3': ['user-1'],
			'0032-FE0F-20E3': ['user-1', 'user-2']
		});
		expect(tally.counts).toEqual([1, 2, 0]);
		expect(tally.total).toBe(2);
		expect(tally.leaders).toEqual([1]);
	});

	test('deleted people do not count', () => {
		const tally = countVotes(poll, { '0031-FE0F-20E3': ['user-1', 'user-9'] }, (id) => id !== 'user-9');
		expect(tally.counts).toEqual([1, 0, 0]);
		expect(tally.total).toBe(1);
	});

	test('a tie is a tie', () => {
		const tally = countVotes(poll, {
			'0031-FE0F-20E3': ['user-1'],
			'0032-FE0F-20E3': ['user-2']
		});
		expect(tally.leaders).toEqual([0, 1]);
	});

	test('votes stay while the list of members is still coming', () => {
		expect(countVoter(false, false, false)).toBe(true);
		expect(countVoter(true, false, false)).toBe(false);
		expect(countVoter(true, true, false)).toBe(true);
	});

	test('the shared examples count the same as for an AI', () => {
		for (const { name, one, answers, votes, counts } of examples) {
			const reactions: Record<string, string[]> = {};
			for (const [user, answer] of votes) (reactions[voteId(answer)] ??= []).push(`user-${user}`);
			expect(countVotes({ question: 'Q', answers: Array.from({ length: answers }, (_, i) => `${i}`), one, ends: null }, reactions).counts, name).toEqual(counts);
		}
	});
});

describe('the votes of one person', () => {
	const me = ['socket-1', 'user-1'];

	test('a second one that does not count is found as well, and how an older app wrote it', () => {
		const signs = signsOf({ '0032-FE0F-20E3': ['user-1'], '0031-20E3': ['user-2', 'user-1'], '0037-FE0F-20E3': ['user-1'], '1F44D': ['user-1'], '0033-FE0F-20E3': ['user-2'] }, me);
		expect([...signs]).toEqual([[1, ['0032-FE0F-20E3']], [0, ['0031-20E3']], [6, ['0037-FE0F-20E3']]]);
		expect(votesOf(signs)).toEqual([0, 1, 6]);
		expect(picksOf(poll, votesOf(signs))).toEqual([0]);
		expect(picksOf(many, votesOf(signs))).toEqual([0, 1]);
	});

	test('a press leaves one vote, or none, whatever was there', () => {
		expect(afterPress(poll, [], 2)).toEqual([2]);
		expect(afterPress(poll, [0, 1], 2)).toEqual([2]);
		expect(afterPress(poll, [0, 1], 0)).toEqual([]);
		expect(afterPress(poll, [0, 1], 1)).toEqual([1]);
		expect(afterPress(many, [0], 1)).toEqual([0, 1]);
		expect(afterPress(many, [0, 1], 0)).toEqual([1]);
	});

	test('what the server does not show yet counts here already', () => {
		const reactions = { '0031-FE0F-20E3': ['user-2', 'user-1'], '1F44D': ['user-1'] };
		const votes = votesOf(signsOf(reactions, me), new Map([[0, false], [2, true]]));
		expect(votes).toEqual([2]);
		expect(withVotes(reactions, me, votes)).toEqual({ '0031-FE0F-20E3': ['user-2'], '1F44D': ['user-1'], '0033-FE0F-20E3': ['user-1'] });
	});
});
