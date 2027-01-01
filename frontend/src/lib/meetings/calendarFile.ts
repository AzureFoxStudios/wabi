/** One meeting as a file that every phone's calendar opens (RFC 5545), with an alarm of its own: it rings without Wabi. */
import { endOf, type Meeting } from './meeting';

const stamp = (at: number) => new Date(at).toISOString().replace(/[-:]|\.\d{3}/g, '');
const words = (text: string) => text.replace(/\\/g, '\\\\').replace(/\r?\n/g, '\\n').replace(/([;,])/g, '\\$1');

/** At most 75 bytes a line; the rest goes on in the next, behind a space. No letter is cut in two. */
function fold(line: string): string {
	const encoder = new TextEncoder();
	let out = '';
	let used = 0;
	for (const letter of line) {
		const size = encoder.encode(letter).length;
		if (used + size > 75) { out += '\r\n '; used = 1; }
		out += letter;
		used += size;
	}
	return out;
}

export function calendarText(meeting: Meeting, place: string, now: number): string {
	return [
		'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Wabi//Meetings//EN',
		'BEGIN:VEVENT',
		// The same each time: taken once more after it was moved, it changes the entry instead of adding one.
		`UID:${meeting.meetingId}@wabi`, `SEQUENCE:${meeting.revision}`, `DTSTAMP:${stamp(now)}`,
		`DTSTART:${stamp(meeting.startsAtMillis)}`, `DTEND:${stamp(endOf(meeting))}`,
		`SUMMARY:${words(meeting.title)}`, `LOCATION:${words(place)}`,
		...(meeting.note ? [`DESCRIPTION:${words(meeting.note)}`] : []),
		'BEGIN:VALARM', 'ACTION:DISPLAY', `DESCRIPTION:${words(meeting.title)}`, 'TRIGGER:-PT10M', 'END:VALARM',
		'END:VEVENT', 'END:VCALENDAR', ''
	].map(fold).join('\r\n');
}

export const fileName = (meeting: Meeting, ending: string) => `${meeting.title.replace(/[\\/:*?"<>|\p{Cc}\s]+/gu, ' ').trim().slice(0, 60) || 'meeting'}.${ending}`;
export const calendarFile = (meeting: Meeting, place: string) => new File([calendarText(meeting, place, Date.now())], fileName(meeting, 'ics'), { type: 'text/calendar' });
