import { describe, expect, test } from 'bun:test';
import { readPoll } from './block';
import { countVotes, isPollVote, myVotes, voteId, voteIndex } from './count';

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
		expect(myVotes(tally, 'user-1')).toEqual([0]);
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
});
