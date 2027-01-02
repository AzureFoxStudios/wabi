import { expect, test } from 'bun:test';
import { packed, painted } from './hours';
import { allAnswered, offersFor, othersIn, questionNewsFor, wants, withGiven, type Question } from './question';

const HOUR = 3_600_000;
const FIRST = Date.UTC(2027, 0, 4);
const marked = (from: number, to: number) => packed(painted(Array(48).fill(false), [{ from, to }], true));
const question = (more: Partial<Question> = {}): Question => ({
	meetingId: 'q', channelId: 'room', title: 'A', note: '', askedUserIds: [2], lengthMinutes: 60, voiceChannelId: null, keepMillis: null, showsNames: true,
	firstMillis: FIRST, halves: 48, createdByUserId: 1, createdAtMicros: 1, mayTake: false, mayThrowAway: false, mayAnswer: true, mine: null, answered: 1, missing: 1, waitsFor: [2], hours: [{ userId: 1, free: marked(36, 42), utcOffsetMinutes: 0 }], ...more
});
const mine = { channelId: 'room', free: marked(38, 48), utcOffsetMinutes: 0, pressedAtMillis: 1 };

test('what was marked here lies over what the server knows, by name or by number', () => {
	const named = withGiven(question(), mine, 2);
	expect(named).toMatchObject({ answered: 2, missing: 0, waitsFor: [] });
	expect(offersFor(named, FIRST)).toMatchObject([{ first: 38, last: 40, howMany: 2, userIds: [1, 2] }]);
	const { hours: _, ...rest } = question({ showsNames: false });
	const counted = withGiven({ ...rest, mine: marked(0, 4), answered: 2, counts: Array.from({ length: 48 }, (_, half) => (half < 3 || (half >= 36 && half < 41) ? 1 : 0)) }, mine, 2);
	expect(counted.answered).toBe(2);
	expect(counted.counts!.slice(0, 4)).toEqual([0, 0, 0, 0]);
	expect(offersFor(counted, FIRST)).toMatchObject([{ first: 38, last: 40, howMany: 2, userIds: [] }]);
});

test('the others are counted without me, by name or by number', () => {
	const named = withGiven(question(), mine, 2);
	const { hours: _, ...rest } = named;
	const byNumber = { ...rest, counts: othersIn(named, null) };
	expect(othersIn(named, 2)).toEqual(othersIn(byNumber, 2));
	expect(othersIn(named, 2)[36]).toBe(1);
	expect(othersIn(named, 2)[44]).toBe(0);
});

test('it wants hours from who was asked, and a pick from who asked once all have answered', () => {
	expect(wants(question())).toBe('hours');
	expect(wants(question({ mayAnswer: false }))).toBeNull();
	const all = question({ mine: marked(0, 2), answered: 2, missing: 0, mayTake: true });
	expect(allAnswered(all)).toBe(true);
	expect(wants(all)).toBe('pick');
	expect(wants({ ...all, mayTake: false })).toBeNull();
	// The whole room was asked: nobody knows when that is everybody.
	expect(wants({ ...all, askedUserIds: [], answered: 9, missing: null })).toBeNull();
});

test('asked by name I hear of it, and whoever asked hears when everybody has answered', () => {
	const kinds = (one: Question, me: number, now = FIRST) => questionNewsFor([one], me, now).map((news) => news.kind);
	expect(kinds(question(), 2)).toEqual(['when']);
	expect(kinds(question({ askedUserIds: [] }), 2)).toEqual([]);
	expect(kinds(question({ mine: marked(0, 1) }), 2)).toEqual([]);
	expect(kinds(question(), 1)).toEqual([]);
	expect(kinds(question({ answered: 2, missing: 0, mine: marked(0, 1) }), 1)).toEqual(['all_answered']);
	expect(kinds(question(), 2, FIRST + 24 * HOUR)).toEqual([]);
});
