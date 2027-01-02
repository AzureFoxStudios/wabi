import { expect, test } from 'bun:test';
import { beginning, DAY, fieldsOf, firstGuess, goneAt, inStream, keepLabelOf, keepLike, keepMillisOf, isNow, MINUTE, momentOf, newsFor, newsKey, nextOf, whenOf, withPressed, type Coming, type Meeting } from './meeting';

const NOW = new Date(2027, 0, 1, 12, 0).getTime();
const HOUR = 60 * MINUTE;
const [ME, OTHER] = [1, 2];
const says = (userId: number, coming: Coming) => ({ userId, coming, lateMinutes: 0, atMillis: NOW });
const meeting = (more: Partial<Meeting> = {}): Meeting => ({
	meetingId: 'm', channelId: 'room', title: 'Boss fight', note: '', state: 'on', startsAtMillis: NOW + 2 * HOUR, lengthMinutes: 60, voiceChannelId: null,
	askedUserIds: [], answers: [says(OTHER, 'yes')], moves: 0, movedFromMillis: null, keepMillis: null, createdByUserId: OTHER, updatedByUserId: OTHER, createdAtMicros: (NOW - HOUR) * 1000, revision: 1, mayChange: false, ...more
});
const kinds = (before: Meeting[], after: Meeting[]) => newsFor(before, after, ME, NOW).map((news) => news.kind);

test('being asked by name is news; a meeting for everybody is not', () => {
	expect(kinds([], [meeting({ askedUserIds: [ME] })])).toEqual(['asked']);
	expect(kinds([], [meeting()])).toEqual([]);
	expect(kinds([], [meeting({ askedUserIds: [ME], answers: [says(ME, 'no')] })])).toEqual([]);
	expect(kinds([], [meeting({ askedUserIds: [ME], startsAtMillis: NOW - 2 * HOUR })])).toEqual([]);
});

test('moved reaches whoever was asked or answered, also with a no; cancelled only whoever counted on it', () => {
	const coming = meeting({ answers: [says(ME, 'maybe')] });
	const cannot = meeting({ answers: [says(ME, 'no')] });
	const moved = meeting({ startsAtMillis: NOW + 5 * HOUR, moves: 1, movedFromMillis: NOW + 2 * HOUR, answers: [] });
	const cancelled = (old: Meeting) => ({ ...old, state: 'cancelled' as const });
	expect(kinds([coming], [moved])).toEqual(['moved']);
	expect(kinds([cannot], [moved])).toEqual(['moved']);
	// There and back while this device was away: the hour is the same, and it asks again.
	expect(kinds([coming], [{ ...coming, moves: 2, answers: [] }])).toEqual(['moved']);
	expect(kinds([meeting()], [moved])).toEqual([]);
	expect(kinds([meeting()], [{ ...moved, askedUserIds: [ME] }])).toEqual(['asked']);
	expect(kinds([coming], [cancelled(coming)])).toEqual(['cancelled']);
	expect(kinds([cannot], [cancelled(cannot)])).toEqual([]);
	// It was cancelled before this device ever heard of it.
	expect(kinds([], [cancelled(coming)])).toEqual([]);
	// My own doing, on this device or another one.
	for (const mine of [cancelled(coming), moved, { ...moved, askedUserIds: [ME] }]) expect(kinds([coming], [{ ...mine, updatedByUserId: ME }])).toEqual([]);
});

test('whoever heard that it was moved is not asked once more for the same time', () => {
	const old = meeting({ askedUserIds: [ME] });
	const moved = meeting({ askedUserIds: [ME], startsAtMillis: NOW + 5 * HOUR, moves: 1, movedFromMillis: NOW + 2 * HOUR });
	const [first] = newsFor([old], [moved], ME, NOW), [then] = newsFor([moved], [moved], ME, NOW);
	expect([first.kind, then.kind]).toEqual(['moved', 'asked']);
	expect(newsKey(then)).toBe(newsKey(first));
	expect(newsKey(first)).not.toBe(newsKey({ kind: 'asked', meeting: old }));
});

test('ten minutes before, whoever comes or may come is told', () => {
	const soon = { startsAtMillis: NOW + 9 * MINUTE };
	expect(beginning([meeting({ ...soon, answers: [says(ME, 'maybe')] })], ME, NOW)).toHaveLength(1);
	expect(beginning([meeting({ ...soon, answers: [says(ME, 'no')] }), meeting(soon)], ME, NOW)).toHaveLength(0);
	expect(isNow(meeting({ startsAtMillis: NOW + 11 * MINUTE }), NOW)).toBe(false);
	expect(isNow(meeting({ startsAtMillis: NOW - 59 * MINUTE }), NOW)).toBe(true);
	expect(isNow(meeting({ startsAtMillis: NOW - 60 * MINUTE }), NOW)).toBe(false);
});

test('an answer that waits for a connection shows, unless the meeting was moved since', () => {
	const pressed = { channelId: 'room', coming: 'yes' as const, lateMinutes: 5, forMove: 0, pressedAtMillis: NOW };
	expect(withPressed(meeting(), pressed, ME).answers.map((answer) => [answer.userId, answer.coming, answer.lateMinutes])).toEqual([[OTHER, 'yes', 0], [ME, 'yes', 5]]);
	expect(withPressed(meeting({ answers: [says(ME, 'no')] }), pressed, ME).answers.map((answer) => answer.coming)).toEqual(['yes']);
	expect(withPressed(meeting({ startsAtMillis: NOW + 3 * HOUR, moves: 1 }), pressed, ME).answers).toHaveLength(1);
	expect(withPressed(meeting({ moves: 2 }), pressed, ME).answers).toHaveLength(1);
	expect(withPressed(meeting({ state: 'cancelled' }), pressed, ME).answers).toHaveLength(1);
});

test('the line shows the next one, and a cancelled one only to whoever counted on it', () => {
	const later = meeting({ meetingId: 'later', startsAtMillis: NOW + 9 * HOUR });
	const off = meeting({ meetingId: 'off', state: 'cancelled', answers: [says(ME, 'yes')] });
	expect(nextOf([later, meeting(), off], ME, NOW)?.meetingId).toBe('m');
	expect(nextOf([later, off], ME, NOW)?.meetingId).toBe('later');
	expect(nextOf([off], ME, NOW)?.meetingId).toBe('off');
	expect(nextOf([{ ...off, answers: [] }], ME, NOW)).toBeNull();
	expect(nextOf([meeting({ startsAtMillis: NOW - 2 * HOUR })], ME, NOW)).toBeNull();
});

test('one that is long over goes with the conversation it was made in', () => {
	const old = meeting({ startsAtMillis: NOW - 3 * DAY, createdAtMicros: (NOW - 4 * DAY) * 1000 });
	expect(inStream([old], NOW - HOUR, NOW)).toEqual([]);
	expect(inStream([old], undefined, NOW)).toEqual([]);
	expect(inStream([old], NOW - 5 * DAY, NOW)).toEqual([old]);
	const yesterday = meeting({ startsAtMillis: NOW - 20 * HOUR, createdAtMicros: (NOW - 4 * DAY) * 1000 });
	expect(inStream([yesterday], undefined, NOW)).toEqual([yesterday]);
});

test('times are written in the clock of the reader', () => {
	const when = whenOf(meeting(), NOW, 'en-GB');
	expect(when).toEqual({ day: 'Friday 1 January', time: '14:00 – 15:00', short: '14:00', away: 'in 2 hours' });
	const next = whenOf({ startsAtMillis: NOW + 2 * DAY, lengthMinutes: 30 }, NOW, 'en-GB');
	expect([next.short, next.away]).toEqual(['Sun 12:00', 'in 2 days']);
	expect(whenOf({ startsAtMillis: NOW + 13 * HOUR, lengthMinutes: 30 }, NOW, 'en-GB').away).toBe('tomorrow');
	expect(whenOf({ startsAtMillis: NOW + 5 * MINUTE - 1000, lengthMinutes: 30 }, NOW, 'en-GB').away).toBe('in 5 minutes');
	expect(whenOf({ startsAtMillis: NOW + 370 * DAY, lengthMinutes: 30 }, NOW, 'en-GB').day).toContain('2028');
});

test('the fields of the form and a moment go both ways', () => {
	expect(fieldsOf(NOW)).toEqual({ date: '2027-01-01', time: '12:00' });
	expect(momentOf('2027-01-01', '12:00')).toBe(NOW);
	expect(momentOf('', '12:00')).toBeNull();
	expect(momentOf('2027-01-01', '')).toBeNull();
	expect(momentOf('2027-02-31', '12:00')).toBeNull();
	expect(fieldsOf(firstGuess(NOW)).time).toBe('13:00');
	expect(fieldsOf(firstGuess(NOW + MINUTE)).time).toBe('14:00');
});

test('how long it is kept counts from its end, and says itself like the steps of a room', () => {
	expect(goneAt(meeting())).toBe(Infinity);
	expect(goneAt(meeting({ keepMillis: 7 * DAY }))).toBe(NOW + 3 * HOUR + 7 * DAY);
	for (const label of ['24h', '3d', '7d', '90d', '5s', '90m', 'forever']) expect(keepLabelOf(keepMillisOf(label))).toBe(label);
	// Never longer than the room: that is what the people in it were promised.
	expect(['24h', '5s', '7d', '240h', '30d', 'forever', 'live', null].map(keepLike)).toEqual(['24h', '5s', '7d', '10d', '30d', 'forever', null, null]);
});
