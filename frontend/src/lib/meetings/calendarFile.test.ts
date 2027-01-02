import { expect, test } from 'bun:test';
import { calendarFile, calendarText } from './calendarFile';
import type { Meeting } from './meeting';

const START = Date.UTC(2027, 0, 3, 13, 0);
const meeting: Meeting = {
	meetingId: 'abc', channelId: 'room', title: 'Plans; food, and "more"', note: 'Bring\nthe list', state: 'on', startsAtMillis: START, lengthMinutes: 90, voiceChannelId: null,
	askedUserIds: [], answers: [], moves: 0, movedFromMillis: null, keepMillis: null, createdByUserId: 1, updatedByUserId: 1, createdAtMicros: 0, revision: 3, mayChange: true
};

test('the calendar file says the moment in UTC, rings ten minutes before and escapes what it must', () => {
	const text = calendarText(meeting, 'Lounge, Wabi', Date.UTC(2027, 0, 1));
	const lines = text.split('\r\n');
	expect(lines[0]).toBe('BEGIN:VCALENDAR');
	expect(text.endsWith('END:VCALENDAR\r\n')).toBe(true);
	for (const line of ['UID:abc@wabi', 'SEQUENCE:3', 'DTSTAMP:20270101T000000Z', 'DTSTART:20270103T130000Z', 'DTEND:20270103T143000Z',
		'SUMMARY:Plans\\; food\\, and "more"', 'LOCATION:Lounge\\, Wabi', 'DESCRIPTION:Bring\\nthe list', 'TRIGGER:-PT10M']) expect(lines).toContain(line);
});

test('long lines are folded at 75 bytes without cutting a letter', () => {
	const title = 'ประชุมทีมงานตลาดนัดวันอาทิตย์ 🍜 '.repeat(4);
	const text = calendarText({ ...meeting, title }, 'Wabi', START);
	for (const line of text.split('\r\n')) expect(new TextEncoder().encode(line).length).toBeLessThanOrEqual(75);
	expect(text.replaceAll('\r\n ', '')).toContain(`SUMMARY:${title}`);
	expect(text).not.toContain('\uFFFD');
});

test('the file has a name every system takes', () => {
	expect(calendarFile({ ...meeting, title: 'a/b: c?' }, 'Wabi').name).toBe('a b c.ics');
	expect(calendarFile({ ...meeting, title: '???' }, 'Wabi').name).toBe('meeting.ics');
});
